import {readFileSync} from 'node:fs';
import {rpc as SorobanRpc, StrKey} from '@stellar/stellar-sdk';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {runFuzz} from '../src/core/fuzz_runner.js';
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
	summary: {noFinding: 6, operationalErrors: 0},
	execution: {vectorsExecuted: 6, vectorsNotRun: 0},
	...over,
});

// The results of the three Testnet contracts used for parity.
const vulnerable = run({
	findings: ['total::ZERO', 'total::ONE', 'total::MAX_U32', 'parts::ZERO'].map(v => finding('share', v, 'supported')),
	invocations: ['total::ZERO', 'total::ONE', 'total::MAX_U32', 'parts::ZERO'].map(v => invocation('share', v, 'UNCONTROLLED_PANIC')),
	summary: {noFinding: 2, operationalErrors: 0},
});
const compute = ['x::MAX_U32', 'y::ZERO', 'y::MAX_U32'];
const adminProbe = run({
	findings: compute.map(v => finding('compute', v, 'inconclusive')),
	invocations: [...compute.map(v => invocation('compute', v, 'UNEXPECTED_ERROR')), invocation('withdraw_fee', 'UNAUTHORIZED_ADDR_CALL', 'NOT_EVALUATED')],
	summary: {noFinding: 20, operationalErrors: 0},
	execution: {vectorsExecuted: 24, vectorsNotRun: 0},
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

	it('vectors skipped by the limit, a timeout or an operational error are INCOMPLETE', () => {
		const cases: Array<Partial<GateInput>> = [
			{execution: {vectorsExecuted: 6, vectorsNotRun: 2}},
			{invocations: [invocation('f', 'v', 'TIMEOUT')]},
			{summary: {noFinding: 5, operationalErrors: 1}},
		];
		for (const over of cases) {
			const gate = evaluateGate(run(over));
			expect(gate.decision).toBe('INCOMPLETE');
			expect(gate.incomplete).toHaveLength(1);
		}
	});

	it('FAIL wins over INCOMPLETE, and the incomplete reasons are still listed', () => {
		const gate = evaluateGate({...vulnerable, execution: {vectorsExecuted: 6, vectorsNotRun: 3}});
		expect(gate.decision).toBe('FAIL');
		expect(gate.incomplete).toEqual(['3 vector(s) skipped by the simulation limit']);
		expect(gate.statement).toContain('The run is incomplete');
	});
});

describe('runFuzz gate', () => {
	it('adds gate to the report and leaves verdict as it was', async () => {
		vi.spyOn(SorobanRpc.Server.prototype, 'simulateTransaction').mockImplementation((async () => ({_parsed: true, id: '1', latestLedger: 1, events: [], result: {auth: [], retval: undefined}})) as never);
		const wasm = new Uint8Array(readFileSync(new URL('./fixtures/broken_access_control.wasm', import.meta.url)));
		const scan = await scanWasmBytes(StrKey.encodeContract(Buffer.alloc(32, 7)), wasm);
		const report = await runFuzz(scan, {maxVectors: 50, subrequestBudget: 1000, seed: 7}, 'kyf-20261204T000000Z-0123456789ab');
		expect(report.verdict).toBe('no findings in this run');
		expect(report.gate).toMatchObject({decision: 'PASS', failOn: 'medium'});
		expect(report.gate.notEvaluated).toHaveLength(report.summary.notEvaluated);
		expect(report.summary.notEvaluated).toBeGreaterThan(0);

		const capped = await runFuzz(scan, {maxVectors: 1, subrequestBudget: 1000, seed: 7}, 'kyf-20261204T000000Z-0123456789ab');
		expect(capped.gate.decision).toBe('INCOMPLETE');
	});
});
