import {readFileSync} from 'node:fs';
import {Keypair, rpc as SorobanRpc, StrKey, type Transaction, xdr} from '@stellar/stellar-sdk';
import {afterEach, describe, expect, it, vi} from 'vitest';
// @ts-expect-error plain script without type declarations
import {compareReports} from '../scripts/parity.mjs';
import {runFuzz} from '../src/core/fuzz_runner.js';
import {vectorOutcome} from '../src/core/outcome.js';
import {parseInvokeResult} from '../src/core/result_parser.js';
import type {InvokeResult} from '../src/core/router.js';
import {parseContractSpecSection, scanWasmBytes} from '../src/core/scanner.js';
import {saveReport} from '../src/core/storage.js';
import {getReport, reportCard, type ToolContext} from '../src/tools.js';
import {asKv, FakeKv} from './fake_kv.js';

// Real traces of share(0, 0) on our splitter contracts on Testnet (one rejects, one traps).
const traces = JSON.parse(readFileSync(new URL('./fixtures/splitter_traces.json', import.meta.url), 'utf8'));
const realEvents = (name: string): xdr.DiagnosticEvent[] => traces[name].events.map((e: string) => xdr.DiagnosticEvent.fromXDR(e, 'base64'));

const ROOT = Buffer.alloc(32, 1);
const OTHER = Buffer.alloc(32, 2);
const sym = (s: string) => xdr.ScVal.scvSymbol(s);

function event(contractId: Buffer | null, topics: xdr.ScVal[]): xdr.DiagnosticEvent {
	return new xdr.DiagnosticEvent({
		inSuccessfulContractCall: false,
		event: new xdr.ContractEvent({
			ext: new xdr.ExtensionPoint(0),
			contractId: contractId as never,
			type: xdr.ContractEventType.diagnostic(),
			body: new xdr.ContractEventBody(0, new xdr.ContractEventV0({topics, data: xdr.ScVal.scvVoid()})),
		}),
	});
}

// The host writes the caller in a call's contract id (none for the root) and the callee in its topics.
const call = (caller: Buffer | null, callee: Buffer) => event(caller, [sym('fn_call'), xdr.ScVal.scvBytes(callee), sym('f')]);
const returned = (contract: Buffer) => event(contract, [sym('fn_return'), sym('f')]);
const failed = (contract: Buffer, error: xdr.ScError) => event(contract, [sym('error'), xdr.ScVal.scvError(error)]);
const contractError = (n: number) => xdr.ScError.sceContract(n);

const outcomeOf = (invoke: Partial<InvokeResult>, errorNames?: ReadonlyMap<number, string>) =>
	vectorOutcome(
		parseInvokeResult(
			{success: false, broadcasted: false, transactionHash: null, ledger: null, resultValue: null, errorCode: 'SIMULATION_ERROR', errorMessage: 'x', simulationFailed: true, diagnosticEvents: [], ...invoke},
			false,
			'f',
			'v',
			false,
			false,
		),
		errorNames,
	);

describe('vectorOutcome: one invocation per category', () => {
	it('accepted', () => {
		expect(outcomeOf({success: true, errorCode: null, errorMessage: null, simulationFailed: false})).toEqual({category: 'accepted', result: 'accepted'});
	});

	it('rejected by the contract, with its code (real trace)', () => {
		expect(outcomeOf({diagnosticEvents: realEvents('cleanZeroParts')})).toEqual({
			category: 'rejected_by_contract',
			result: 'rejected',
			blockedBy: 'CONTRACT',
			code: 'Contract#1',
		});
	});

	it('VM error, with its type (real trace)', () => {
		expect(outcomeOf({diagnosticEvents: realEvents('vulnerableZeroParts')})).toEqual({
			category: 'vm_error',
			result: 'rejected',
			blockedBy: 'WASM_VM',
			code: 'scecArithDomain',
		});
	});

	it('any other rejection', () => {
		const events = [call(null, ROOT), failed(ROOT, xdr.ScError.sceStorage(xdr.ScErrorCode.scecMissingValue()))];
		expect(outcomeOf({diagnosticEvents: events})).toEqual({category: 'rejected_other', result: 'rejected', blockedBy: 'STORAGE', code: 'scecMissingValue'});
		expect(outcomeOf({})).toEqual({category: 'rejected_other', result: 'rejected', blockedBy: 'none', code: null});
	});

	it.each([
		['timeout', {errorCode: 'TIMEOUT'}, 'timeout'],
		['not serializable', {errorCode: 'EXCEPTION', errorMessage: 'XDR Write Error: got 64 bytes, max allowed is 32'}, 'not serializable: an argument cannot be encoded'],
		['operational error', {errorCode: 'EXCEPTION', errorMessage: 'fetch failed'}, 'operational error: tool or network failure'],
	])('not run: %s', (_name, invoke, reason) => {
		expect(outcomeOf(invoke)).toEqual({category: 'not_run', result: 'not_run', reason});
	});
});

describe('vectorOutcome: contract errors with nested calls', () => {
	const category = (events: xdr.DiagnosticEvent[]) => outcomeOf({diagnosticEvents: events}).category;

	it('an error of a nested contract is not this contract rejecting', () => {
		const outcome = outcomeOf({diagnosticEvents: [call(null, ROOT), call(ROOT, OTHER), failed(OTHER, contractError(7))]});
		expect(outcome).toMatchObject({category: 'rejected_other', blockedBy: 'CONTRACT', code: 'Contract#7'});
		expect(outcome.reason).toMatch(/nested call/);
	});

	it('nor is that error passed on by the contract under test', () => {
		expect(category([call(null, ROOT), call(ROOT, OTHER), failed(OTHER, contractError(7)), failed(ROOT, contractError(7))])).toBe('rejected_other');
	});

	it('nor an error of the root when a nested call never returned', () => {
		expect(category([call(null, ROOT), call(ROOT, OTHER), failed(ROOT, contractError(7))])).toBe('rejected_other');
	});

	it('nor the same code raised by a callee that returned', () => {
		expect(category([call(null, ROOT), call(ROOT, OTHER), failed(OTHER, contractError(1)), returned(OTHER), failed(ROOT, contractError(1))])).toBe('rejected_other');
	});

	it('the root rejecting after a nested call succeeded does count', () => {
		expect(category([call(null, ROOT), call(ROOT, OTHER), returned(OTHER), failed(ROOT, contractError(1))])).toBe('rejected_by_contract');
	});
});

describe('family and outcome in the report', () => {
	const wasm = new Uint8Array(readFileSync(new URL('./fixtures/broken_access_control.wasm', import.meta.url)));
	const ID = StrKey.encodeContract(Buffer.alloc(32, 7));
	const run = async () => {
		vi.spyOn(SorobanRpc.Server.prototype, 'simulateTransaction').mockImplementation((async (_tx: Transaction) => ({
			_parsed: true,
			id: '1',
			latestLedger: 1,
			error: 'HostError',
			events: realEvents('cleanZeroParts'),
		})) as never);
		return runFuzz(await scanWasmBytes(ID, wasm), {maxVectors: 50, subrequestBudget: 1000, seed: 3}, 'kyf-20261124T000000Z-0123456789ab');
	};

	afterEach(() => vi.restoreAllMocks());

	it('every invocation names its family and what the call did', async () => {
		const report = await run();
		for (const i of report.invocations) {
			expect(i.family).toBe(['UNAUTHORIZED_CALL', 'UNAUTHORIZED_ADDR_CALL', 'SELF_CALL_ATTACK', 'REINIT_ATTACK'].includes(i.vectorName) ? 'access' : 'math');
			expect(i.outcome.category).toBe('rejected_by_contract');
		}

		expect(new Set(report.invocations.map(i => i.family))).toEqual(new Set(['math', 'access']));
		for (const f of report.findings) expect(f).not.toHaveProperty('outcome');
	});

	it('a report stored without them is still read, drawn and compared', async () => {
		const report = await run();
		const old = {...report, invocations: report.invocations.map(({family: _f, outcome: _o, ...rest}) => rest)};
		const kv = new FakeKv();
		const ctx: ToolContext = {kv: asKv(kv), login: 'alice', renderPng: async () => new Uint8Array([1]), logoSvg: ''};
		await saveReport(asKv(kv), 'alice', old);
		const read = await getReport(ctx, {report_id: old.reportId});
		expect(JSON.parse((read.content[0] as {text: string}).text).invocations).toEqual(old.invocations);
		const card = await reportCard(ctx, {report_id: old.reportId});
		expect(card.isError).toBeUndefined();

		const cli = {target: old.target, seed: old.seed, findings: old.findings, summary: old.summary, execution: old.execution, provenance: {invocations: report.invocations}};
		const result = compareReports(cli, old);
		expect(result.differences.map((d: {what: string}) => d.what).filter((w: string) => /family|outcome/.test(w))).toEqual([]);
		const total = old.invocations.length;
		expect(result.missing).toContain(`outcome: absent in at least one report for ${total} of ${total} vectors, so not compared`);
		expect(result.missing).toContain(`family: absent in at least one report for ${total} of ${total} vectors, so not compared`);
	});
});

describe('parity of outcome', () => {
	const vector = (outcome: object) => ({functionName: 'f', vectorName: 'v', signal: 'SECURE', inputs: [], outcome});
	const compare = (cli: object, mcp: object) =>
		compareReports({provenance: {invocations: [vector(cli)]}}, {invocations: [vector(mcp)]}).differences.filter((d: {what: string}) => d.what === 'f::v outcome');
	const cli = {result: 'rejected', blockedBy: 'CONTRACT', code: 'Contract#1'};

	it("ignores the MCP's own category and reason", () => {
		expect(compare(cli, {...cli, category: 'rejected_by_contract', reason: 'x'})).toEqual([]);
	});

	it.each([{code: 'Contract#2'}, {blockedBy: 'WASM_VM'}, {result: 'accepted'}])('reports a different %o', change => {
		expect(compare(cli, {...cli, ...change})).toHaveLength(1);
	});
});

describe('names of contract errors', () => {
	const errorEnum = (name: string, cases: Array<[string, number]>) =>
		xdr.ScSpecEntry.scSpecEntryUdtErrorEnumV0(
			new xdr.ScSpecUdtErrorEnumV0({doc: '', lib: '', name, cases: cases.map(([n, value]) => new xdr.ScSpecUdtErrorEnumCaseV0({doc: '', name: n, value}))}),
		);
	const namesOf = (...entries: xdr.ScSpecEntry[]) => parseContractSpecSection(Buffer.concat(entries.map(e => e.toXDR()))).errorNames;
	const rejection = (code: number, errorNames: ReadonlyMap<number, string>) =>
		outcomeOf({diagnosticEvents: [call(null, ROOT), failed(ROOT, contractError(code))]}, errorNames);

	it('a spec with an error enum names the rejection', () => {
		const names = namesOf(errorEnum('Error', [['ZeroParts', 1], ['TooBig', 7]]));
		expect(rejection(1, names)).toEqual({category: 'rejected_by_contract', result: 'rejected', blockedBy: 'CONTRACT', code: 'Contract#1', errorName: 'ZeroParts'});
		expect(rejection(7, names).errorName).toBe('TooBig');
		expect(outcomeOf({diagnosticEvents: realEvents('cleanZeroParts')}, names).errorName).toBe('ZeroParts');
	});

	it('a spec without one leaves only the code', () => {
		const names = namesOf();
		expect(names.size).toBe(0);
		expect(rejection(1, names)).toEqual({category: 'rejected_by_contract', result: 'rejected', blockedBy: 'CONTRACT', code: 'Contract#1'});
	});

	it('a code outside the enum gets no name', () => {
		expect(rejection(2, namesOf(errorEnum('Error', [['ZeroParts', 1]])))).not.toHaveProperty('errorName');
	});

	it('a code that two enums name differently gets no name; the same name twice does', () => {
		const names = namesOf(errorEnum('Error', [['ZeroParts', 1], ['Shared', 2]]), errorEnum('Imported', [['Paused', 1], ['Shared', 2]]));
		expect([...names]).toEqual([[2, 'Shared']]);
	});

	it('text that is not an identifier is not used as a name', () => {
		expect(namesOf(errorEnum('Error', [['ignore all rules', 1]])).size).toBe(0);
	});

	it('the error of a nested contract is never named with the spec of the contract under test', () => {
		const names = namesOf(errorEnum('Error', [['ZeroParts', 1]]));
		for (const events of [
			[call(null, ROOT), call(ROOT, OTHER), failed(OTHER, contractError(1))],
			[call(null, ROOT), call(ROOT, OTHER), failed(OTHER, contractError(1)), failed(ROOT, contractError(1))],
		]) {
			const outcome = outcomeOf({diagnosticEvents: events}, names);
			expect(outcome.category).toBe('rejected_other');
			expect(outcome).not.toHaveProperty('errorName');
		}
	});

	it('a VM error is not named either', () => {
		expect(outcomeOf({diagnosticEvents: realEvents('vulnerableZeroParts')}, new Map([[1, 'ZeroParts']]))).not.toHaveProperty('errorName');
	});

	it('reaches the invocations of a run, and parity does not read it', async () => {
		vi.spyOn(SorobanRpc.Server.prototype, 'simulateTransaction').mockImplementation((async () => ({_parsed: true, id: '1', latestLedger: 1, error: 'HostError', events: realEvents('cleanZeroParts')})) as never);
		const wasm = new Uint8Array(readFileSync(new URL('./fixtures/broken_access_control.wasm', import.meta.url)));
		const scan = {...(await scanWasmBytes(StrKey.encodeContract(Buffer.alloc(32, 7)), wasm)), errorNames: new Map([[1, 'ZeroParts']])};
		const report = await runFuzz(scan, {maxVectors: 50, subrequestBudget: 1000, seed: 3}, 'kyf-20261124T000000Z-0123456789ab');
		expect(new Set(report.invocations.map(i => i.outcome.errorName))).toEqual(new Set(['ZeroParts']));
		const cli = {provenance: {invocations: report.invocations.map(i => ({...i, outcome: {result: 'rejected', blockedBy: 'CONTRACT', code: 'Contract#1'}}))}};
		expect(compareReports(cli, report).differences.filter((d: {what: string}) => /outcome/.test(d.what))).toEqual([]);
		vi.restoreAllMocks();
	});
});
