import {readFileSync} from 'node:fs';
import {rpc as SorobanRpc, StrKey} from '@stellar/stellar-sdk';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {incompleteCauses, runFuzz} from '../src/core/fuzz_runner.js';
import {evaluateGate, type GateInput} from '../src/core/gate.js';
import {scanWasmBytes} from '../src/core/scanner.js';

type Finding = GateInput['findings'][number];
type Signal = GateInput['invocations'][number]['signal'];

const finding = (functionName: string, vectorName: string, status: Finding['status'], severity: Finding['severity'] = 'MEDIUM'): Finding => ({
	functionName,
	vectorName,
	status,
	severity,
});
const invocation = (functionName: string, vectorName: string, signal: Signal) => ({functionName, vectorName, signal});
const run = (over: Partial<GateInput> = {}): GateInput => ({
	findings: [],
	invocations: [],
	summary: {noFinding: 6},
	execution: {vectorsExecuted: 6},
	incomplete: [],
	...over,
});

// The results of the three Testnet contracts used for parity.
const vulnerable = run({
	findings: ['total::ZERO', 'total::ONE', 'total::MAX_U32', 'parts::ZERO'].map(v => finding('share', v, 'supported')),
	invocations: ['total::ZERO', 'total::ONE', 'total::MAX_U32', 'parts::ZERO'].map(v => invocation('share', v, 'UNCONTROLLED_PANIC')),
	summary: {noFinding: 2},
});
const compute = ['x::MAX_U32', 'y::ZERO', 'y::MAX_U32'];
const adminProbe = run({
	findings: compute.map(v => finding('compute', v, 'inconclusive')),
	invocations: [...compute.map(v => invocation('compute', v, 'UNEXPECTED_ERROR')), invocation('withdraw_fee', 'UNAUTHORIZED_ADDR_CALL', 'NOT_EVALUATED')],
	summary: {noFinding: 20},
	execution: {vectorsExecuted: 24},
});

afterEach(() => vi.restoreAllMocks());

describe('evaluateGate', () => {
	it('clean contract: no findings is PASS, worded as no finding in this run', () => {
		const gate = evaluateGate(run(), {failOn: 'medium'});
		expect(gate).toMatchObject({decision: 'PASS', failing: [], notCounted: [], notEvaluated: [], incomplete: []});
		expect(gate.statement).toContain('6 with no finding in this run');
		expect(gate.statement).not.toMatch(/secure|safe|protected/i);
		expect(gate.statement).not.toContain('Authorization');
	});

	it('vulnerable contract: supported UNCONTROLLED_PANIC findings FAIL at medium, not at high', () => {
		const gate = evaluateGate(vulnerable, {failOn: 'medium'});
		expect(gate.decision).toBe('FAIL');
		expect(gate.failing).toEqual(vulnerable.findings);
		expect(evaluateGate(vulnerable, {failOn: 'high'})).toMatchObject({decision: 'PASS', failing: [], notCounted: vulnerable.findings});
	});

	it('admin-probe-v2 with context: PASS, listing the inconclusive and not evaluated vectors', () => {
		const gate = evaluateGate(adminProbe, {failOn: 'medium'});
		expect(gate.decision).toBe('PASS');
		expect(gate.notCounted.map(f => `${f.functionName}::${f.vectorName}`)).toEqual(compute.map(v => `compute::${v}`));
		expect(gate.notEvaluated).toEqual([{functionName: 'withdraw_fee', vectorName: 'UNAUTHORIZED_ADDR_CALL'}]);
		expect(gate.incomplete).toEqual([]);
		expect(gate.statement).toContain('Authorization was not evaluated');
		expect(gate.statement).not.toMatch(/secure|safe|protected/i);
	});

	it('the default is medium, never info', () => {
		expect(evaluateGate(run()).failOn).toBe('medium');
		expect(evaluateGate(run({findings: [finding('f', 'v', 'supported', 'LOW')]})).decision).toBe('PASS');
	});

	it('hypotheses and inconclusive findings count only when asked, each on its own flag', () => {
		const input = run({findings: [finding('f', 'h', 'hypothesis', 'HIGH'), finding('f', 'i', 'inconclusive')]});
		expect(evaluateGate(input).decision).toBe('PASS');
		expect(evaluateGate(input, {includeHypotheses: true}).failing.map(f => f.vectorName)).toEqual(['h']);
		expect(evaluateGate(input, {includeInconclusive: true}).failing.map(f => f.vectorName)).toEqual(['i']);
		expect(evaluateGate(input, {includeHypotheses: true, failOn: 'critical'}).decision).toBe('PASS');
	});

	it('says authorization was not evaluated only for access vectors', () => {
		const statement = (...names: string[]) => evaluateGate(run({invocations: names.map(v => invocation('f', v, 'NOT_EVALUATED'))})).statement;
		for (const name of ['UNAUTHORIZED_CALL', 'REINIT_ATTACK', 'SELF_CALL_ATTACK', 'UNAUTHORIZED_ADDR_CALL']) {
			expect(statement(name)).toContain('Authorization was not evaluated');
			expect(statement(name)).not.toContain('Some vectors were not evaluated');
		}

		expect(statement('amount::ONE')).toContain('Some vectors were not evaluated (1)');
		expect(statement('amount::ONE')).not.toContain('Authorization');
		expect(statement('amount::ONE', 'UNAUTHORIZED_CALL')).toMatch(/whether 1 access vector.*Some vectors were not evaluated \(1\)/);
	});

	it('FAIL wins over INCOMPLETE, and the incomplete reasons are still listed', () => {
		const gate = evaluateGate({...vulnerable, incomplete: ['3 vector(s) skipped by the run limit']});
		expect(gate.decision).toBe('FAIL');
		expect(gate.incomplete).toEqual(['3 vector(s) skipped by the run limit']);
		expect(gate.statement).toContain('The run is incomplete');
	});
});

describe('runFuzz gate', () => {
	// Functions: get_value(), set_admin_value(admin, value), secure_set_admin_value(admin, value).
	const wasm = new Uint8Array(readFileSync(new URL('./fixtures/broken_access_control.wasm', import.meta.url)));
	const scan = () => scanWasmBytes(StrKey.encodeContract(Buffer.alloc(32, 7)), wasm);
	const fuzz = async (maxVectors = 50, target?: Awaited<ReturnType<typeof scan>>) =>
		runFuzz(target ?? (await scan()), {maxVectors, subrequestBudget: 1000, seed: 7}, 'kyf-20261204T000000Z-0123456789ab');
	const answer = (extra: object) =>
		vi
			.spyOn(SorobanRpc.Server.prototype, 'simulateTransaction')
			.mockImplementation((async () => ({_parsed: true, id: '1', latestLedger: 1, events: [], ...extra})) as never);
	const accepted = () => answer({result: {auth: [], retval: undefined}});

	it('adds gate, leaves verdict as it was; SECURE and NOT_EVALUATED vectors are not incomplete', async () => {
		accepted();
		const report = await fuzz();
		expect(report.verdict).toBe('no findings in this run');
		expect(report.summary.noFinding).toBeGreaterThan(0);
		expect(report.summary.notEvaluated).toBeGreaterThan(0);
		expect(report.gate).toMatchObject({decision: 'PASS', failOn: 'medium', incomplete: []});
		expect(report.gate.notEvaluated).toHaveLength(report.summary.notEvaluated);
		expect(report.gate.statement).toContain('Authorization was not evaluated');
	});

	it('inconclusive findings are not incomplete', async () => {
		answer({error: 'HostError: Error(Storage, MissingValue)'});
		const report = await fuzz();
		expect(report.summary.byStatus.inconclusive).toBeGreaterThan(0);
		expect(report.gate).toMatchObject({decision: 'PASS', incomplete: []});
	});

	it('cause: vectors skipped by the run limit', async () => {
		accepted();
		const report = await fuzz(1);
		expect(report.gate.decision).toBe('INCOMPLETE');
		expect(report.gate.incomplete).toEqual([`${report.execution.vectorsNotRun} vector(s) skipped by the run limit`]);
	});

	it('cause: timeout', () => {
		// The simulation router never returns TIMEOUT today, so this cause is checked on the function itself.
		const incomplete = incompleteCauses({vectorsExecuted: 6, skippedByLimit: 0, timedOut: 2, operationalErrors: 0});
		expect(incomplete).toEqual(['2 vector(s) timed out']);
		expect(evaluateGate(run({incomplete})).decision).toBe('INCOMPLETE');
	});

	it('cause: operational error', async () => {
		vi.spyOn(SorobanRpc.Server.prototype, 'simulateTransaction').mockImplementation((async () => {
			throw new Error('network down');
		}) as never);
		const report = await fuzz();
		expect(report.gate.decision).toBe('INCOMPLETE');
		expect(report.gate.incomplete).toEqual([`${report.summary.operationalErrors} operational error(s)`]);
	});

	it('cause: no vector was executed, and the statement says 0', async () => {
		const full = await scan();
		const report = await fuzz(50, {...full, functions: full.functions.filter(f => f.name === 'get_value')});
		expect(report.execution.vectorsExecuted).toBe(0);
		expect(report.gate.decision).toBe('INCOMPLETE');
		expect(report.gate.incomplete).toEqual(['no vector was executed']);
		expect(report.gate.statement.match(/0 vector\(s\) executed/g)).toHaveLength(1);
		expect(report.gate.statement).not.toContain('no vector was executed');
	});
});
