import {readFileSync} from 'node:fs';
import {rpc as SorobanRpc, scValToBigInt, StrKey, type Transaction, xdr} from '@stellar/stellar-sdk';
import {afterEach, describe, expect, it, vi} from 'vitest';
// @ts-expect-error plain script without type declarations
import {compareReports} from '../scripts/parity.mjs';
import {runFuzz, shareBudget} from '../src/core/fuzz_runner.js';
import {BLOCKED_BEFORE_ACCESS} from '../src/core/outcome.js';
import {reportMarkdown} from '../src/core/report_markdown.js';
import type {ScanResult, ScannedFunction} from '../src/core/scanner.js';
import {attackVals, baseline} from '../src/core/type_gen.js';
import type {UdtRegistry} from '../src/core/udt_registry.js';

const ROOT = Buffer.alloc(32, 7);
const ID = StrKey.encodeContract(ROOT);
const T = xdr.ScSpecTypeDef;
const fn = (name: string, ...params: Array<[string, xdr.ScSpecTypeDef]>): ScannedFunction => ({
	name,
	params: params.map(([n, type]) => ({name: n, type})),
	hasReturn: false,
	outputs: [],
});
const scanOf = (functions: ScannedFunction[], errorNames: Array<[number, string]> = []): ScanResult => ({
	contractId: ID,
	bytecodeSize: 1,
	functions,
	udtRegistry: new Map(),
	errorNames: new Map(errorNames),
});

function errorEvents(error: xdr.ScError): xdr.DiagnosticEvent[] {
	const event = (contractId: Buffer | null, topics: xdr.ScVal[]) =>
		new xdr.DiagnosticEvent({
			inSuccessfulContractCall: false,
			event: new xdr.ContractEvent({
				ext: new xdr.ExtensionPoint(0),
				contractId: contractId as never,
				type: xdr.ContractEventType.diagnostic(),
				body: new xdr.ContractEventBody(0, new xdr.ContractEventV0({topics, data: xdr.ScVal.scvVoid()})),
			}),
		});
	return [event(null, [xdr.ScVal.scvSymbol('fn_call'), xdr.ScVal.scvBytes(ROOT), xdr.ScVal.scvSymbol('f')]), event(ROOT, [xdr.ScVal.scvSymbol('error'), xdr.ScVal.scvError(error)])];
}

type Call = {name: string; args: xdr.ScVal[]};
/** `answer` returns the error of a call, or null to accept it. */
function simulate(answer: (call: Call) => xdr.ScError | null) {
	const calls: Call[] = [];
	vi.spyOn(SorobanRpc.Server.prototype, 'simulateTransaction').mockImplementation((async (tx: Transaction) => {
		const [operation] = tx.operations as unknown as Array<{func: xdr.HostFunction}>;
		const invoke = operation!.func.invokeContract();
		const call = {name: invoke.functionName().toString(), args: invoke.args()};
		calls.push(call);
		const error = answer(call);
		return error
			? {_parsed: true, id: '1', latestLedger: 1, error: 'HostError', events: errorEvents(error)}
			: {_parsed: true, id: '1', latestLedger: 1, results: [], transactionData: '', minResourceFee: '0'};
	}) as never);
	return calls;
}

const run = (scan: ScanResult, maxVectors = 50) => runFuzz(scan, {maxVectors, subrequestBudget: 1000, seed: 3}, 'kyf-20261215T000000Z-0123456789ab');
const contract = (n: number) => xdr.ScError.sceContract(n);

afterEach(() => vi.restoreAllMocks());

describe('A1: an argument XDR cannot carry', () => {
	it('is not evaluable, with its reason, and does not keep the run from passing', async () => {
		const calls = simulate(() => null);
		const report = await run(scanOf([fn('tag', ['label', T.scSpecTypeSymbol()])]));
		const oversize = report.invocations.find(i => i.vectorName === 'label::OVERSIZE_SYMBOL')!;
		expect(oversize).toMatchObject({signal: 'NOT_EVALUATED', outcome: {category: 'not_run', reason: 'not serializable: an argument cannot be encoded'}});
		expect(report.coverage.notEvaluated[0]!.details).toMatch(/not evaluable, an argument cannot be encoded in XDR/);
		expect(report.summary).toMatchObject({operationalErrors: 0, notEvaluated: 1, totalFindings: 0});
		expect(report.gate.decision).toBe('PASS');
		expect(report.gate.statement).toContain('Some vectors were not evaluated (1).');
		// It never reached the network.
		expect(calls).toHaveLength(report.invocations.length - 1);
	});

	it('a network failure is still an operational error', async () => {
		vi.spyOn(SorobanRpc.Server.prototype, 'simulateTransaction').mockRejectedValue(new Error('fetch failed'));
		const report = await run(scanOf([fn('tag', ['flag', T.scSpecTypeBool()])]));
		expect(report.summary.operationalErrors).toBeGreaterThan(0);
		expect(report.gate.decision).toBe('INCOMPLETE');
	});
});

describe('A2: tuple structs', () => {
	const u32 = T.scSpecTypeU32();
	const udt = (name: string) => T.scSpecTypeUdt(new xdr.ScSpecTypeUdt({name}));
	// Eleven fields, so ordering by name ("10" before "2") would show.
	const registry: UdtRegistry = new Map([
		['Wide', {kind: 'struct', name: 'Wide', fields: Array.from({length: 11}, (_, i) => ({name: String(i), type: i === 10 ? T.scSpecTypeBool() : u32}))}],
		['Named', {kind: 'struct', name: 'Named', fields: [{name: 'b', type: u32}, {name: 'a', type: udt('Wide')}]}],
	]);

	it('are vectors in index order, as baseline and as attacks', () => {
		const base = baseline(udt('Wide'), registry)!;
		expect(base.switch().name).toBe('scvVec');
		expect(base.vec()!.map(v => v.switch().name).at(-1)).toBe('scvBool');
		const attacks = attackVals(udt('Wide'), registry);
		expect(attacks.every(a => a.val.switch().name === 'scvVec' && a.val.vec()!.length === 11)).toBe(true);
		const second = attacks.find(a => a.name === 'Wide.2::MAX_U32')!.val.vec()!;
		expect(scValToBigInt(second[2]!)).toBe(4294967295n);
	});

	it('named structs stay maps sorted by name, also with a tuple struct inside', () => {
		const sent = baseline(udt('Named'), registry)!;
		expect(sent.map()!.map(e => e.key().sym().toString())).toEqual(['a', 'b']);
		expect(sent.map()![0]!.val().switch().name).toBe('scvVec');
	});
});

describe('A3: the budget is shared between families', () => {
	it('deals one vector per family before any family gets a second', () => {
		expect(shareBudget([[6, 1, 0, 0], [6, 1, 2, 0]], 3)).toEqual([[1, 1, 0, 0], [0, 0, 1, 0]]);
		expect(shareBudget([[6, 1, 0, 0], [6, 1, 2, 0]], 6)).toEqual([[2, 1, 0, 0], [0, 1, 2, 0]]);
	});

	it('gives everything when the budget covers it', () => {
		expect(shareBudget([[6, 1, 0, 0], [3, 0, 2, 4]], 50)).toEqual([[6, 1, 0, 0], [3, 0, 2, 4]]);
		expect(shareBudget([], 5)).toEqual([]);
	});

	const scan = scanOf([fn('compute', ['x', T.scSpecTypeU32()], ['y', T.scSpecTypeU32()]), fn('initialize', ['n', T.scSpecTypeU32()])]);

	it('a low max_vectors still reaches the access family', async () => {
		simulate(() => null);
		const report = await run(scan, 2);
		expect(report.invocations.map(i => i.family).sort()).toEqual(['access', 'math']);
		expect(report.execution).toMatchObject({vectorsExecuted: 2, vectorsNotRun: report.execution.vectorsGenerated - 2});
		const families = report.coverage.families;
		expect(families.reduce((sum, f) => sum + f.notExecuted, 0)).toBe(report.execution.vectorsNotRun);
	});

	it('with room for all, runs the same vectors in the same order as before', async () => {
		simulate(() => null);
		const report = await run(scan);
		expect(report.execution.vectorsNotRun).toBe(0);
		expect(report.invocations.map(i => `${i.functionName}:${i.family}`)).toEqual([...Array(6).fill('compute:math'), ...Array(3).fill('initialize:math'), 'initialize:access', 'initialize:access']);
	});
});

describe('A4: an access vector stopped by another check is not SECURE', () => {
	const address = T.scSpecTypeAddress();
	const withdraw = fn('withdraw_fee', ['to', address], ['amount', T.scSpecTypeI128()]);
	const accessOf = async (functions: ScannedFunction[], error: xdr.ScError, name?: string) => {
		simulate(() => error);
		const report = await run(scanOf(functions, name ? [[1, name]] : []));
		return {report, access: report.invocations.filter(i => i.family === 'access')};
	};

	it('InvalidAmount before the permission check: not evaluated, with the reason', async () => {
		const {report, access} = await accessOf([withdraw], contract(1), 'InvalidAmount');
		expect(access.map(i => [i.vectorName, i.signal])).toEqual([['UNAUTHORIZED_ADDR_CALL', 'NOT_EVALUATED']]);
		const [listed] = report.coverage.notEvaluated;
		expect(listed!.details).toBe(`UNAUTHORIZED_ADDR_CALL: not evaluated, ${BLOCKED_BEFORE_ACCESS} (Contract#1 InvalidAmount)`);
		expect(report.gate.decision).toBe('PASS');
		expect(report.gate.statement).toContain('Authorization was not evaluated');
		// The outcome still says what happened; math vectors are untouched.
		expect(access[0]!.outcome).toMatchObject({category: 'rejected_by_contract', errorName: 'InvalidAmount'});
		expect(report.invocations.filter(i => i.family === 'math').every(i => i.signal === 'SECURE')).toBe(true);
	});

	it.each(['NotAdmin', 'Unauthorized', 'NotOwner', 'MissingRole'])('%s', async name => {
		const {access} = await accessOf([withdraw], contract(1), name);
		// MissingRole reads as missing state, not as a refused caller: stay on the careful side.
		expect(access[0]!.signal).toBe(name === 'MissingRole' ? 'NOT_EVALUATED' : 'SECURE');
	});

	it('a structural auth error is the access control', async () => {
		const {access} = await accessOf([withdraw], xdr.ScError.sceAuth(xdr.ScErrorCode.scecInvalidAction()));
		expect(access[0]!.signal).toBe('SECURE');
	});

	it('an error with no name is not evidence either way', async () => {
		const {access} = await accessOf([withdraw], contract(1));
		expect(access[0]!.signal).toBe('NOT_EVALUATED');
	});

	it('AlreadyInitialized covers the re-initialisation vector, not the permission one', async () => {
		const {access} = await accessOf([fn('initialize', ['admin', address])], contract(1), 'AlreadyInitialized');
		expect(access.map(i => [i.vectorName, i.signal])).toEqual([
			['UNAUTHORIZED_CALL', 'NOT_EVALUATED'],
			['REINIT_ATTACK', 'SECURE'],
		]);
	});

	it('parity reports it as an expected difference, with the counts it moves', async () => {
		const {report} = await accessOf([withdraw], contract(1), 'InvalidAmount');
		const invocations = report.invocations.map(i => ({...i, signal: 'SECURE', family: undefined}));
		const cli = {
			target: report.target,
			seed: report.seed,
			findings: [],
			summary: report.summary,
			execution: report.execution,
			provenance: {invocations},
			coverage: {notEvaluated: [], operationalErrors: []},
		};
		const result = compareReports(cli, report);
		expect(result.differences).toEqual([]);
		expect(result.expected.map((d: {what: string}) => d.what)).toEqual(['withdraw_fee::UNAUTHORIZED_ADDR_CALL signal', 'count: no finding', 'count: not evaluated']);
		// The same change on a math vector is a real difference.
		const math = {...report, invocations: report.invocations.map(i => (i.family === 'math' ? {...i, signal: 'NOT_EVALUATED'} : i))};
		expect(compareReports(cli, math).differences.length).toBeGreaterThan(0);
	});
});

describe('A4: the note on base values of 0', () => {
	it('says which vectors failed on a base 0 and which arguments were never combined', async () => {
		// As compute: x * y / y, so y = 0 traps.
		simulate(({args}) => (scValToBigInt(args[1]!) === 0n ? xdr.ScError.sceWasmVm(xdr.ScErrorCode.scecArithDomain()) : null));
		const report = await run(scanOf([fn('compute', ['x', T.scSpecTypeU32()], ['y', T.scSpecTypeU32()])]));
		expect(report.coverage.zeroBaseline).toEqual([{functionName: 'compute', blocked: {params: ['y'], vectors: 2}, neverCombined: ['x', 'y']}]);
		const markdown = reportMarkdown(report);
		expect(markdown).toContain('### Limited by a base value of 0');
		expect(markdown).toContain('- `compute`: 2 vector(s) failed while `y` held 0, which may be why.');
		expect(markdown).toContain('was not tested');
	});

	it('does not blame a base 0 for a permission rejection', async () => {
		simulate(() => contract(1));
		const report = await run(scanOf([fn('set_value', ['caller', T.scSpecTypeAddress()], ['value', T.scSpecTypeU32()])], [[1, 'NotAdmin']]));
		expect(report.coverage).not.toHaveProperty('zeroBaseline');
	});

	it('says nothing when nothing was limited', async () => {
		simulate(() => null);
		const report = await run(scanOf([fn('set', ['n', T.scSpecTypeU32()])]));
		expect(report.coverage).not.toHaveProperty('zeroBaseline');
		expect(reportMarkdown(report)).not.toContain('base value of 0');
	});
});
