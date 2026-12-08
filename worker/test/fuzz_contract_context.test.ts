import {readFileSync} from 'node:fs';
import {Client} from '@modelcontextprotocol/client';
import {InMemoryTransport, McpServer} from '@modelcontextprotocol/server';
import {Address, Keypair, rpc as SorobanRpc, StrKey, type Transaction} from '@stellar/stellar-sdk';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {containsSecretKey} from '../src/core/guards.js';
import {scanWasmBytes} from '../src/core/scanner.js';
import {fuzzContractInput} from '../src/schemas.js';
import {fuzzContract, getReport, setContext, type ToolContext} from '../src/tools.js';
import {asKv, FakeKv} from './fake_kv.js';

// Valid checksum from constant bytes; it points at nothing real.
const FAKE_ID = StrKey.encodeContract(Buffer.alloc(32, 7));
const ADMIN = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 9)).publicKey();
const wasm = new Uint8Array(readFileSync(new URL('./fixtures/broken_access_control.wasm', import.meta.url)));
// Fixture functions: get_value(), set_admin_value(admin: Address, value: i128), secure_set_admin_value(admin, value).
const CONTEXT = {version: 1, roles: {admin: ADMIN}, knownValues: {value: {type: 'i128', value: '1000'}, typo: {type: 'u32', value: 1}}};

const makeCtx = (kv: FakeKv, login = 'alice'): ToolContext => ({kv: asKv(kv), login, scan: async id => scanWasmBytes(id, wasm)});
const json = (r: {content: Array<{type: string; text?: string}>}) => JSON.parse(r.content[0]!.text!);
const text = (r: {content: Array<{type: string; text?: string}>}) => r.content[0]!.text!;

/** Every simulation answers with a storage error (an inconclusive finding); the arguments are recorded. */
function recordSimulations() {
	const calls: string[] = [];
	vi.spyOn(SorobanRpc.Server.prototype, 'simulateTransaction').mockImplementation((async (tx: Transaction) => {
		calls.push(tx.source + '|' + (tx.operations[0] as unknown as {func: {toXDR(f: 'hex'): string}}).func.toXDR('hex'));
		return {_parsed: true, id: '1', latestLedger: 1, error: 'HostError: Error(Storage, MissingValue)', events: []};
	}) as never);
	return calls;
}

async function newContext(kv: FakeKv, extra: {seed?: number} = {}, login = 'alice'): Promise<string> {
	return json(await setContext(makeCtx(kv, login), {context: CONTEXT, ...extra})).context_id;
}

afterEach(() => vi.restoreAllMocks());

describe('fuzz_contract with context_id', () => {
	it('applies the context, reports provenance per finding, and stores the context_id with the report', async () => {
		const calls = recordSimulations();
		const kv = new FakeKv();
		const contextId = await newContext(kv);
		const r = json(await fuzzContract(makeCtx(kv), {contract_id: FAKE_ID, max_vectors: 50, context_id: contextId}));

		expect(r.context_id).toBe(contextId);
		expect(r.contextId).toBe(contextId);
		expect(r.context).toEqual({keysUsed: ['knownValues.value', 'roles.admin'], keysUnused: ['knownValues.typo']});
		expect(r.provenance.percent).toBe(100);
		expect(r.seed.generated).toBe(true);

		const admin = new Address(ADMIN).toScVal().toXDR('hex');
		expect(calls.some(c => c.includes(admin))).toBe(true);

		const withAdmin = r.findings.filter((f: {inputs: Array<{configKey?: string}>}) => f.inputs.some(i => i.configKey === 'roles.admin'));
		expect(withAdmin.length).toBeGreaterThan(0);
		for (const f of r.findings) expect(f.inputs.length).toBe(f.functionName === 'get_value' ? 0 : 2);

		const stored = json(await getReport(makeCtx(kv), {report_id: r.report_id}));
		expect(stored.contextId).toBe(contextId);
		expect(stored.findings).toEqual(r.findings);

		// The values of set_context are in the owner's report, and no secret key is.
		type Input = {configKey?: string; value?: string};
		const inputs: Input[] = [...stored.findings, ...stored.invocations].flatMap((e: {inputs: Input[]}) => e.inputs);
		const valuesOf = (key: string) => [...new Set(inputs.filter(i => i.configKey === key).map(i => i.value))];
		expect(valuesOf('roles.admin')).toEqual([ADMIN]);
		expect(valuesOf('knownValues.value')).toEqual(['1000']);
		expect(containsSecretKey(stored)).toBe(false);
	});

	it("uses the context's fixed seed, so two runs repeat the same test data", async () => {
		const kv = new FakeKv();
		const contextId = await newContext(kv, {seed: 42});
		const first = recordSimulations();
		const a = json(await fuzzContract(makeCtx(kv), {contract_id: FAKE_ID, max_vectors: 50, context_id: contextId}));
		vi.restoreAllMocks();
		const second = recordSimulations();
		const b = json(await fuzzContract(makeCtx(kv), {contract_id: FAKE_ID, max_vectors: 50, context_id: contextId}));
		expect(a.seed).toEqual({value: 42, generated: false});
		expect(second).toEqual(first);
		expect(b.findings).toEqual(a.findings);
	});

	it("the call's seed overrides the context's", async () => {
		recordSimulations();
		const kv = new FakeKv();
		const contextId = await newContext(kv, {seed: 42});
		const r = json(await fuzzContract(makeCtx(kv), {contract_id: FAKE_ID, max_vectors: 5, context_id: contextId, seed: 7}));
		expect(r.seed).toEqual({value: 7, generated: false});
	});

	it("another user's, a missing or a malformed context_id is refused without using the fuzz quota", async () => {
		const sim = recordSimulations();
		const kv = new FakeKv();
		const bobs = await newContext(kv, {}, 'bob');
		const foreign = await fuzzContract(makeCtx(kv), {contract_id: FAKE_ID, context_id: bobs});
		expect(foreign.isError).toBe(true);
		expect(text(foreign)).toMatch(/Context not found/);

		const missing = await fuzzContract(makeCtx(kv), {contract_id: FAKE_ID, context_id: 'ctx-20261124T000000Z-0123456789ab'});
		expect(text(missing)).toBe(text(foreign));

		const malformed = await fuzzContract(makeCtx(kv), {contract_id: FAKE_ID, context_id: 'kyf-20261124T000000Z-0123456789ab'});
		expect(malformed.isError).toBe(true);
		expect(text(malformed)).toBe('Invalid context_id: expected the context_id returned by set_context (ctx-...).');

		expect([...kv.store.keys()].filter(k => k.startsWith('rl:fuzz:'))).toEqual([]);
		expect(sim).toEqual([]);
	});
});

describe('fuzz_contract with seed only', () => {
	it('repeats the same test data for the same seed and records it', async () => {
		const first = recordSimulations();
		const a = json(await fuzzContract(makeCtx(new FakeKv()), {contract_id: FAKE_ID, max_vectors: 10, seed: 5}));
		vi.restoreAllMocks();
		const second = recordSimulations();
		await fuzzContract(makeCtx(new FakeKv()), {contract_id: FAKE_ID, max_vectors: 10, seed: 5});
		expect(a.seed).toEqual({value: 5, generated: false});
		expect(second).toEqual(first);
		expect('context' in a).toBe(false);
		expect('context_id' in a).toBe(false);
	});

	it('rejects an invalid seed before using the quota', async () => {
		const kv = new FakeKv();
		const r = await fuzzContract(makeCtx(kv), {contract_id: FAKE_ID, seed: -1});
		expect(r.isError).toBe(true);
		expect(text(r)).toBe('seed must be an integer from 0 to 4294967295.');
		expect(kv.store.size).toBe(0);
	});
});

describe('fuzz_contract over MCP (real input schema)', () => {
	const connect = async (kv: FakeKv) => {
		const server = new McpServer({name: 'test', version: '0'});
		server.registerTool('fuzz_contract', {description: 'fuzz', inputSchema: fuzzContractInput}, args => fuzzContract(makeCtx(kv), args));
		const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
		const client = new Client({name: 'client', version: '0'});
		await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
		return client;
	};

	it('passes context_id and seed through', async () => {
		recordSimulations();
		const kv = new FakeKv();
		const contextId = await newContext(kv);
		const client = await connect(kv);
		const r = await client.callTool({name: 'fuzz_contract', arguments: {contract_id: FAKE_ID, max_vectors: 3, context_id: contextId, seed: 9}});
		expect(r.isError).toBeFalsy();
		expect(json(r as never)).toMatchObject({context_id: contextId, seed: {value: 9, generated: false}});
	});

	it('refuses a misspelled contextId instead of running without the context', async () => {
		const sim = recordSimulations();
		const kv = new FakeKv();
		const client = await connect(kv);
		const r = await client.callTool({name: 'fuzz_contract', arguments: {contract_id: FAKE_ID, contextId: 'ctx-20261124T000000Z-0123456789ab'}});
		expect(r.isError).toBe(true);
		expect(text(r as never)).toMatch(/unrecognized field.*Accepted: .*context_id/);
		expect(sim).toEqual([]);
	});
});
