import {readFileSync} from 'node:fs';
import {rpc as SorobanRpc, StrKey} from '@stellar/stellar-sdk';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {simulationAllowance} from '../src/core/fuzz_runner.js';
import {scanWasmBytes} from '../src/core/scanner.js';
import {fuzzContractInput} from '../src/schemas.js';
import {FakeKv} from './fake_kv.js';
import {fuzzContract, getReport, listFunctions, reportCard, scanContractTool, type ToolContext} from '../src/tools.js';

// Valid checksum, generated at runtime from 32 constant bytes; it points at nothing real.
const FAKE_ID = StrKey.encodeContract(Buffer.alloc(32, 7));

const wasm = new Uint8Array(readFileSync(new URL('./fixtures/broken_access_control.wasm', import.meta.url)));
const makeCtx = (kv: FakeKv, login: string | null = 'alice'): ToolContext => ({
	kv: kv as unknown as KVNamespace,
	login: login ?? undefined,
	scan: async id => scanWasmBytes(id, wasm),
});
const text = (r: {content: Array<{text: string}>}) => r.content[0]!.text;

afterEach(() => vi.restoreAllMocks());

describe('input validation', () => {
	it('rejects malformed contract ids, other networks, other modes and bad max_vectors', async () => {
		const ctx = makeCtx(new FakeKv());
		for (const bad of ['', 'G' + 'A'.repeat(55), 'C' + 'A'.repeat(54), 'c' + 'a'.repeat(55), 'C' + '1'.repeat(55)]) {
			const r = await listFunctions(ctx, {contract_id: bad});
			expect(r.isError).toBe(true);
			expect(text(r)).toContain('Invalid contract_id');
		}

		expect(text(await listFunctions(ctx, {contract_id: FAKE_ID, network: 'mainnet'}))).toContain('Testnet only');
		expect(text(await fuzzContract(ctx, {contract_id: FAKE_ID, network: 'public'}))).toContain('no mainnet');
		expect(text(await fuzzContract(ctx, {contract_id: FAKE_ID, mode: 'broadcast'}))).toContain('only accepted value is "simulate"');
		expect(text(await fuzzContract(ctx, {contract_id: FAKE_ID, max_vectors: 51}))).toContain('between 1 and 50');
		expect(text(await fuzzContract(ctx, {contract_id: FAKE_ID, max_vectors: 0}))).toContain('between 1 and 50');
	});

	it('requires a signed-in user', async () => {
		const r = await scanContractTool(makeCtx(new FakeKv(), null), {contract_id: FAKE_ID});
		expect(r.isError).toBe(true);
	});
});

describe('scan and reports', () => {
	it('list_functions returns input and output types', async () => {
		const r = JSON.parse(text(await listFunctions(makeCtx(new FakeKv()), {contract_id: FAKE_ID})));
		const fn = r.functions.find((f: {name: string}) => f.name === 'get_value');
		expect(fn.returns).toEqual(['I128']);
		const setter = r.functions.find((f: {name: string}) => f.name === 'set_admin_value');
		expect(setter.parameters).toEqual([
			{name: 'admin', type: 'Address'},
			{name: 'value', type: 'I128'},
		]);
	});

	it('scan_contract stores the report for 24h and only its owner can read it', async () => {
		const kv = new FakeKv();
		const scan = JSON.parse(text(await scanContractTool(makeCtx(kv, 'alice'), {contract_id: FAKE_ID})));
		expect(scan.report_id).toMatch(/^kyf-\d{8}T\d{6}Z-[0-9a-f]{12}$/);
		expect(scan.scan.totalFunctions).toBe(3);
		expect(kv.ttl.get(`report:${scan.report_id}`)).toBe(86400);

		const own = JSON.parse(text(await getReport(makeCtx(kv, 'alice'), {report_id: scan.report_id})));
		expect(own.reportId).toBe(scan.report_id);

		const other = await getReport(makeCtx(kv, 'bob'), {report_id: scan.report_id});
		expect(other.isError).toBe(true);
		expect(text(other)).toContain('Report not found');
		const missing = await getReport(makeCtx(kv, 'alice'), {report_id: 'kyf-20260101T000000Z-aaaaaaaaaaaa'});
		expect(text(missing)).toBe(text(other)); // does not reveal whether it exists
		expect((await getReport(makeCtx(kv, 'alice'), {report_id: '../x'})).isError).toBe(true);
	});
});

describe('fuzz_contract', () => {
	const mockSimulate = (impl: () => unknown) =>
		vi.spyOn(SorobanRpc.Server.prototype, 'simulateTransaction').mockImplementation((async () => impl()) as never);

	it('simulates only, honours max_vectors, and reports "no findings in this run" with a disclaimer', async () => {
		const sim = mockSimulate(() => ({_parsed: true, id: '1', latestLedger: 1, events: [], result: {auth: [], retval: undefined}}));
		const send = vi.spyOn(SorobanRpc.Server.prototype, 'sendTransaction');
		const r = JSON.parse(text(await fuzzContract(makeCtx(new FakeKv()), {contract_id: FAKE_ID, max_vectors: 5})));
		expect(sim.mock.calls.length).toBe(5);
		expect(send).not.toHaveBeenCalled();
		expect(r.execution).toMatchObject({vectorsExecuted: 5, broadcastTransactions: 0});
		expect(r.execution.vectorsNotRun).toBeGreaterThan(0);
		expect(r.execution.vectorsNotGenerated).toBe(0);
		expect(r.execution.vectorsGenerated).toBe(r.execution.vectorsExecuted + r.execution.vectorsNotRun);
		expect(r.execution.note).toContain('not run because the limit of 5');
		expect(r.verdict).toBe('no findings in this run');
		expect(r.disclaimer).toContain('Not a security guarantee');
		expect(r.summary.notEvaluated).toBeGreaterThanOrEqual(0);
		expect(text({content: [{text: JSON.stringify(r)}]})).not.toMatch(/\b(is|are|contract is) (secure|safe)\b/i);
	});

	it('explains when the contract has fewer vectors than requested', async () => {
		mockSimulate(() => ({_parsed: true, id: '1', latestLedger: 1, events: [], result: {auth: [], retval: undefined}}));
		const r = JSON.parse(text(await fuzzContract(makeCtx(new FakeKv()), {contract_id: FAKE_ID, max_vectors: 50})));
		const e = r.execution;
		expect(e.vectorsNotRun).toBe(0);
		expect(e.vectorsNotGenerated).toBe(e.simulationLimit - e.vectorsExecuted);
		expect(e.vectorsNotGenerated).toBeGreaterThan(0);
		expect(e.note).toMatch(/only has \d+ possible vectors/);
	});

	it('an accepted access-control vector is NOT_EVALUATED, never a finding', async () => {
		mockSimulate(() => ({_parsed: true, id: '1', latestLedger: 1, events: [], result: {auth: [], retval: undefined}}));
		const r = JSON.parse(text(await fuzzContract(makeCtx(new FakeKv()), {contract_id: FAKE_ID, max_vectors: 50})));
		expect(r.summary.totalFindings).toBe(0);
		expect(r.summary.notEvaluated).toBeGreaterThan(0);
		expect(r.findings).toEqual([]);
	});

	it('a storage error with no explanatory trace is inconclusive, and tool failures are not findings', async () => {
		mockSimulate(() => ({_parsed: true, id: '1', latestLedger: 1, error: 'HostError: Error(Storage, MissingValue)', events: []}));
		const r = JSON.parse(text(await fuzzContract(makeCtx(new FakeKv()), {contract_id: FAKE_ID, max_vectors: 10})));
		expect(r.verdict).not.toBe('no findings in this run');
		expect(new Set(r.findings.map((f: {status: string}) => f.status))).toEqual(new Set(['inconclusive']));

		mockSimulate(() => {
			throw new Error('network down');
		});
		const e = JSON.parse(text(await fuzzContract(makeCtx(new FakeKv()), {contract_id: FAKE_ID, max_vectors: 3})));
		expect(e.summary.totalFindings).toBe(0);
		expect(e.summary.operationalErrors).toBeGreaterThan(0);
	});

	it('limits fuzz calls to 20 per hour per user, with a clear message', async () => {
		mockSimulate(() => ({_parsed: true, id: '1', latestLedger: 1, events: [], result: {auth: [], retval: undefined}}));
		const kv = new FakeKv();
		for (let i = 0; i < 20; i++) {
			expect((await fuzzContract(makeCtx(kv), {contract_id: FAKE_ID, max_vectors: 1})).isError).toBeUndefined();
		}

		const blocked = await fuzzContract(makeCtx(kv), {contract_id: FAKE_ID, max_vectors: 1});
		expect(blocked.isError).toBe(true);
		expect(text(blocked)).toMatch(/Rate limit reached: 20 fuzz calls per hour/);
		expect((await fuzzContract(makeCtx(kv, 'bob'), {contract_id: FAKE_ID, max_vectors: 1})).isError).toBeUndefined();
	});

	it('gate defaults to medium with supported findings only, and follows fail_on and the include flags', async () => {
		mockSimulate(() => ({_parsed: true, id: '1', latestLedger: 1, error: 'HostError: Error(Storage, MissingValue)', events: []}));
		const kv = new FakeKv();
		const fuzz = async (extra: object) =>
			JSON.parse(text(await fuzzContract(makeCtx(kv), {contract_id: FAKE_ID, max_vectors: 50, seed: 7, ...extra})));

		const byDefault = await fuzz({});
		expect(byDefault.summary.byStatus.inconclusive).toBeGreaterThan(0);
		expect(byDefault.gate).toMatchObject({decision: 'PASS', failOn: 'medium', includeHypotheses: false, includeInconclusive: false, failing: []});

		const asked = await fuzz({include_inconclusive: true, include_hypotheses: true, fail_on: 'info'});
		expect(asked.gate).toMatchObject({decision: 'FAIL', failOn: 'info', includeHypotheses: true, includeInconclusive: true});
		expect(asked.gate.failing).toHaveLength(asked.findings.length);
		const critical = await fuzz({include_inconclusive: true, fail_on: 'critical'});
		expect(critical.gate).toMatchObject({decision: 'PASS', failOn: 'critical', failing: []});

		// Only gate depends on these settings.
		expect(asked.verdict).toBe(byDefault.verdict);
		expect(asked.summary).toEqual(byDefault.summary);
		const stored = JSON.parse(text(await getReport(makeCtx(kv), {report_id: asked.report_id})));
		expect(stored.gate).toEqual(asked.gate);
		// The causes of an incomplete run are kept when the settings change.
		const capped = await fuzz({max_vectors: 1, fail_on: 'high'});
		expect(capped.gate).toMatchObject({decision: 'INCOMPLETE', failOn: 'high'});
		expect(capped.gate.incomplete).toHaveLength(1);
	});

	it('refuses an unknown fail_on before using the quota or simulating', async () => {
		const sim = mockSimulate(() => ({}));
		const kv = new FakeKv();
		for (const fail_on of ['severe', 'MEDIUM', '']) {
			const r = await fuzzContract(makeCtx(kv), {contract_id: FAKE_ID, fail_on});
			expect(r.isError).toBe(true);
			expect(text(r)).toBe('fail_on must be one of info, low, medium, high, critical.');
		}

		expect(sim).not.toHaveBeenCalled();
		expect([...kv.store.keys()]).toEqual([]);
		expect(fuzzContractInput.safeParse({contract_id: FAKE_ID, fail_on: 'severe'}).success).toBe(false);
		expect(fuzzContractInput.safeParse({contract_id: FAKE_ID, fail_on: 'high', include_hypotheses: true, include_inconclusive: false}).success).toBe(true);
	});

	it('keeps simulations within the subrequest budget', () => {
		expect(simulationAllowance(50, 50)).toBe(47);
		expect(simulationAllowance(20, 50)).toBe(20);
		expect(simulationAllowance(50, 1000)).toBe(50);
		expect(simulationAllowance(50, 3)).toBe(0);
	});
});

describe('report_card', () => {
	const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
	const withRender = (kv: FakeKv, login: string | null = 'alice'): ToolContext => ({...makeCtx(kv, login), renderPng: async () => PNG});

	it('returns an image block and the same summary as text, for the owner only', async () => {
		const kv = new FakeKv();
		const scan = JSON.parse(text(await scanContractTool(makeCtx(kv, 'alice'), {contract_id: FAKE_ID})));
		const own = await reportCard(withRender(kv, 'alice'), {report_id: scan.report_id});
		expect(own.isError).toBeUndefined();
		const [image, summary] = own.content as Array<{type: string; data?: string; mimeType?: string; text?: string}>;
		expect(image!.type).toBe('image');
		expect(image!.mimeType).toBe('image/png');
		expect(Buffer.from(image!.data!, 'base64').subarray(0, 8)).toEqual(Buffer.from(PNG.subarray(0, 8)));
		expect(summary!.text).toContain('SCAN REPORT');
		expect(summary!.text).toContain('FUNCTIONS: 3');

		const other = await reportCard(withRender(kv, 'bob'), {report_id: scan.report_id});
		expect(other.isError).toBe(true);
		expect(text(other)).toContain('Report not found');
		expect((await reportCard(withRender(kv, null), {report_id: scan.report_id})).isError).toBe(true);
		expect((await reportCard(withRender(kv, 'alice'), {report_id: 'nope'})).isError).toBe(true);
	});

	it('falls back to the text summary when the image cannot be rendered', async () => {
		const kv = new FakeKv();
		const scan = JSON.parse(text(await scanContractTool(makeCtx(kv, 'alice'), {contract_id: FAKE_ID})));
		const ctx: ToolContext = {...makeCtx(kv, 'alice'), renderPng: async () => { throw new Error('wasm failed'); }};
		const r = await reportCard(ctx, {report_id: scan.report_id});
		expect(r.isError).toBeUndefined();
		expect(r.content).toHaveLength(1);
		expect(text(r)).toContain('The image could not be generated');
		expect(text(r)).toContain('Not a security guarantee');
	});
});
