import {readFileSync} from 'node:fs';
import {rpc as SorobanRpc, scValToBigInt, StrKey, type Transaction, xdr} from '@stellar/stellar-sdk';
import {afterEach, describe, expect, it, vi} from 'vitest';
// @ts-expect-error plain script without type declarations
import {compareReports} from '../scripts/parity.mjs';
import {runFuzz} from '../src/core/fuzz_runner.js';
import {GROUPING_NOTE, groupFindings, type GroupableFinding} from '../src/core/grouped_findings.js';
import type {ScanResult} from '../src/core/scanner.js';
import {saveReport} from '../src/core/storage.js';
import {analyzeDiagnosticTrace, type DiagnosticTraceAnalysis} from '../src/core/trace_analyzer.js';
import {getReport, reportCard, type ToolContext} from '../src/tools.js';
import {asKv, FakeKv} from './fake_kv.js';

// Real trace of share(0, 0) trapping on our vulnerable splitter on Testnet.
const traces = JSON.parse(readFileSync(new URL('./fixtures/splitter_traces.json', import.meta.url), 'utf8'));
const {contractId, error} = traces.vulnerableZeroParts;
const events = (name: string): xdr.DiagnosticEvent[] => traces[name].events.map((e: string) => xdr.DiagnosticEvent.fromXDR(e, 'base64'));
const trap = analyzeDiagnosticTrace(events('vulnerableZeroParts'));
const other = analyzeDiagnosticTrace(events('cleanZeroParts'));

const u32 = (name: string) => ({name, type: xdr.ScSpecTypeDef.scSpecTypeU32()});
const splitter: ScanResult = {
	contractId,
	bytecodeSize: 1,
	functions: [{name: 'share', params: [u32('total'), u32('parts')], hasReturn: true, outputs: []}],
	udtRegistry: new Map(),
	errorNames: new Map(),
};

/** As the vulnerable splitter: parts = 0 traps, anything else succeeds. */
function run() {
	vi.spyOn(SorobanRpc.Server.prototype, 'simulateTransaction').mockImplementation((async (tx: Transaction) => {
		const [operation] = tx.operations as unknown as Array<{func: xdr.HostFunction}>;
		const parts = scValToBigInt(operation!.func.invokeContract().args()[1]!);
		return parts === 0n
			? {_parsed: true, id: '1', latestLedger: 1, error, events: events('vulnerableZeroParts')}
			: {_parsed: true, id: '1', latestLedger: 1, results: [], transactionData: '', minResourceFee: '0'};
	}) as never);
	return runFuzz(splitter, {maxVectors: 50, subrequestBudget: 1000, seed: 2026}, 'kyf-20261124T000000Z-0123456789ab');
}

const finding = (vectorName: string, extra: Partial<GroupableFinding> = {}): GroupableFinding => ({
	functionName: 'share',
	vectorName,
	signal: 'UNCONTROLLED_PANIC',
	severity: 'MEDIUM',
	status: 'supported',
	inputs: [{param: 'parts', value: '0'}],
	reproduce: {command: `cmd ${vectorName}`, note: 'n'},
	...extra,
});
const indexes = (findings: GroupableFinding[], list: DiagnosticTraceAnalysis[]) => groupFindings(findings, list).groups.map(g => g.findingIndexes);

afterEach(() => vi.restoreAllMocks());

describe('groupedFindings of a run', () => {
	it('4 findings of the splitter are 1 group, with identical arguments counted once', async () => {
		const report = await run();
		expect(report.findings).toHaveLength(4);
		const {summary, note, groups} = report.groupedFindings;
		expect(summary).toBe('4 findings grouped into 1');
		expect(note).toBe(GROUPING_NOTE);
		expect(groups).toHaveLength(1);
		const [group] = groups;
		expect(group).toMatchObject({functionName: 'share', signal: report.findings[0]!.signal, status: report.findings[0]!.status, vectorCount: 4, findingIndexes: [0, 1, 2, 3]});
		expect(group!.reproduce).toEqual(report.findings[0]!.reproduce);
		expect(group!.sentValues.map(s => [s.values.map(v => v.value).join(','), s.count, s.vectorNames])).toEqual([
			['0,0', 2, ['total::ZERO', 'parts::ZERO']],
			['1,0', 1, ['total::ONE']],
			['4294967295,0', 1, ['total::MAX_U32']],
		]);
		expect(report.gate.statement).toContain('4 finding(s)');
	});

	it('parity does not read it', async () => {
		const report = await run();
		const cli = {provenance: {invocations: report.invocations}, findings: report.findings};
		const {groupedFindings: _g, ...without} = report;
		expect(compareReports(cli, {...report, groupedFindings: {groups: 'anything'}})).toEqual(compareReports(cli, without));
	});

	it('a report stored without it is still read and drawn', async () => {
		const {groupedFindings: _g, ...old} = await run();
		const kv = new FakeKv();
		const ctx: ToolContext = {kv: asKv(kv), login: 'alice', renderPng: async () => new Uint8Array([1]), logoSvg: ''};
		await saveReport(asKv(kv), 'alice', old);
		const read = await getReport(ctx, {report_id: old.reportId});
		const stored = JSON.parse((read.content[0] as {text: string}).text);
		expect(stored).not.toHaveProperty('groupedFindings');
		expect(stored.findings).toHaveLength(4);
		expect((await reportCard(ctx, {report_id: old.reportId})).isError).toBeUndefined();
	});
});

describe('groupFindings: what is never put together', () => {
	it('two different traces', () => {
		expect(indexes([finding('a'), finding('b'), finding('c')], [trap, other, trap])).toEqual([[0, 2], [1]]);
	});

	it('different statuses, functions, signals or severities with the same trace', () => {
		const findings = [
			finding('a'),
			finding('b', {status: 'hypothesis'}),
			finding('c', {status: 'inconclusive'}),
			finding('d', {functionName: 'split'}),
			finding('e', {signal: 'UNEXPECTED_ERROR'}),
			finding('f', {severity: 'HIGH'}),
		];
		expect(indexes(findings, findings.map(() => trap))).toEqual([[0], [1], [2], [3], [4], [5]]);
	});

	it('findings without a trace: each one is a group of 1', () => {
		const empty = analyzeDiagnosticTrace([]);
		expect(indexes([finding('a'), finding('b')], [empty, empty])).toEqual([[0], [1]]);
		const undecoded = {...trap, malformed: true};
		expect(indexes([finding('a'), finding('b')], [undecoded, undecoded])).toEqual([[0], [1]]);
	});

	it('arguments without a value are not taken as identical', () => {
		const unknown = {inputs: [{param: 'parts'}]};
		const [group] = groupFindings([finding('a', unknown), finding('b', unknown)], [trap, trap]).groups;
		expect(group!.sentValues.map(s => s.count)).toEqual([1, 1]);
	});

	it('takes the command from the first finding that has one', () => {
		const none = {reproduce: {command: null, reason: 'x', note: 'n'}};
		const [group] = groupFindings([finding('a', none), finding('b')], [trap, trap]).groups;
		expect(group!.reproduce.command).toBe('cmd b');
	});

	it('says so when there are none', () => {
		expect(groupFindings([], [])).toMatchObject({summary: '0 findings grouped into 0', groups: []});
	});
});
