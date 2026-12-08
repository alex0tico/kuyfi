import {readFileSync} from 'node:fs';
import {rpc as SorobanRpc, StrKey, type Transaction, xdr} from '@stellar/stellar-sdk';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {FAMILIES_NOTE} from '../src/core/family_coverage.js';
import {runFuzz, type FuzzReport} from '../src/core/fuzz_runner.js';
import {scanWasmBytes, type ScanResult} from '../src/core/scanner.js';
import {saveReport} from '../src/core/storage.js';
import {getReport, reportCard, type ToolContext} from '../src/tools.js';
import {asKv, FakeKv} from './fake_kv.js';

const ID = StrKey.encodeContract(Buffer.alloc(32, 7));
const wasm = new Uint8Array(readFileSync(new URL('./fixtures/broken_access_control.wasm', import.meta.url)));
// Real trace of our clean splitter rejecting share(0, 0) with Contract#1.
const traces = JSON.parse(readFileSync(new URL('./fixtures/splitter_traces.json', import.meta.url), 'utf8'));
const rejection: xdr.DiagnosticEvent[] = traces.cleanZeroParts.events.map((e: string) => xdr.DiagnosticEvent.fromXDR(e, 'base64'));
const scan = async (): Promise<ScanResult> => ({...(await scanWasmBytes(ID, wasm)), errorNames: new Map([[1, 'ZeroParts']])});

/** Every other simulation succeeds; the rest are rejected by the contract. */
async function run(maxVectors = 50, scanned?: ScanResult): Promise<FuzzReport> {
	let n = 0;
	vi.spyOn(SorobanRpc.Server.prototype, 'simulateTransaction').mockImplementation((async (tx: Transaction) => {
		// The real client serializes the transaction before sending it.
		tx.toXDR();
		return n++ % 2 === 0
			? {_parsed: true, id: '1', latestLedger: 1, results: [], transactionData: '', minResourceFee: '0'}
			: {_parsed: true, id: '1', latestLedger: 1, error: 'HostError', events: rejection};
	}) as never);
	return runFuzz(scanned ?? (await scan()), {maxVectors, subrequestBudget: 1000, seed: 3}, 'kyf-20261124T000000Z-0123456789ab');
}

const RESULTS = ['accepted', 'rejected_by_contract', 'vm_error', 'rejected_other', 'no_result'] as const;
type Counts = Record<(typeof RESULTS)[number] | 'generated' | 'executed' | 'notExecuted', number>;

/** The families add up to `execution`, and every family and function adds up inside. */
function expectTotals(report: FuzzReport) {
	const {families} = report.coverage;
	const total = (key: keyof Counts) => families.reduce((sum, f) => sum + f[key], 0);
	expect(total('generated')).toBe(report.execution.vectorsGenerated);
	expect(total('executed')).toBe(report.execution.vectorsExecuted);
	expect(total('notExecuted')).toBe(report.execution.vectorsNotRun);
	expect(total('executed')).toBe(report.invocations.length);

	for (const family of families) {
		for (const group of [family, ...family.functions] as Counts[]) {
			expect(group.generated).toBe(group.executed + group.notExecuted);
			expect(group.executed).toBe(RESULTS.reduce((sum, key) => sum + group[key], 0));
		}

		for (const key of [...RESULTS, 'generated', 'executed', 'notExecuted'] as const) {
			expect(family.functions.reduce((sum, f) => sum + f[key], 0)).toBe(family[key]);
		}

		for (const fn of family.functions) {
			expect(fn.contractErrors.reduce((sum, e) => sum + e.count, 0)).toBe(fn.rejected_by_contract);
		}
	}
}

afterEach(() => vi.restoreAllMocks());

describe('coverage.families', () => {
	it('adds up to the totals of execution and names the rejections per function', async () => {
		const report = await run();
		expectTotals(report);
		expect(report.coverage.familiesNote).toBe(FAMILIES_NOTE);
		expect(report.coverage.families.map(f => f.family)).toEqual(['math', 'access', 'fee', 'liquidity']);

		const math = report.coverage.families[0]!;
		expect(math.rejected_by_contract).toBeGreaterThan(0);
		expect(math.accepted).toBeGreaterThan(0);
		expect(math).not.toHaveProperty('notExecutedReason');
		const rejected = math.functions.find(f => f.rejected_by_contract > 0)!;
		expect(rejected.contractErrors).toEqual([{code: 'Contract#1', errorName: 'ZeroParts', count: rejected.rejected_by_contract}]);
	});

	it('breaks down the vectors the run limit left out, with the reason', async () => {
		const report = await run(5);
		expect(report.execution.vectorsNotRun).toBeGreaterThan(0);
		expectTotals(report);
		const skipped = report.coverage.families.filter(f => f.notExecuted > 0);
		expect(skipped.length).toBeGreaterThan(0);
		for (const f of skipped) expect(f.notExecutedReason).toBe('the limit of 5 simulations was reached');
	});

	it('lists a family that generated no vector, with zeros', async () => {
		const fee = (await run()).coverage.families.find(f => f.family === 'fee')!;
		expect(fee).toEqual({family: 'fee', generated: 0, executed: 0, accepted: 0, rejected_by_contract: 0, vm_error: 0, rejected_other: 0, no_result: 0, notExecuted: 0, functions: []});
	});

	it('counts a vector that could not be sent as executed with no result, with the reason', async () => {
		const base = await scan();
		const symbol = {...base, functions: [{name: 'tag', params: [{name: 'label', type: xdr.ScSpecTypeDef.scSpecTypeSymbol()}], hasReturn: false, outputs: []}]};
		const report = await run(50, symbol);
		expectTotals(report);
		expect(report.coverage.families[0]).toMatchObject({no_result: 1, noResultReasons: ['not serializable: an argument cannot be encoded']});
	});

	it('a report stored without it is still read and drawn', async () => {
		const report = await run();
		const {families: _f, familiesNote: _n, ...coverage} = report.coverage;
		const old = {...report, coverage};
		const kv = new FakeKv();
		const ctx: ToolContext = {kv: asKv(kv), login: 'alice', renderPng: async () => new Uint8Array([1]), logoSvg: ''};
		await saveReport(asKv(kv), 'alice', old);
		const read = await getReport(ctx, {report_id: old.reportId});
		expect(JSON.parse((read.content[0] as {text: string}).text).coverage).toEqual(coverage);
		expect((await reportCard(ctx, {report_id: old.reportId})).isError).toBeUndefined();
	});
});
