import {readFileSync} from 'node:fs';
import {rpc as SorobanRpc, scValToBigInt, type Transaction, xdr} from '@stellar/stellar-sdk';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {FAMILIES_NOTE} from '../src/core/family_coverage.js';
import {runFuzz, type FuzzReport} from '../src/core/fuzz_runner.js';
import {GROUPING_NOTE} from '../src/core/grouped_findings.js';
import {REPRODUCE_NOTE} from '../src/core/reproduce.js';
import {inlineCode, MAX_MARKDOWN_CHARS, PASS_MEANING, reportMarkdown} from '../src/core/report_markdown.js';
import type {ScanResult} from '../src/core/scanner.js';
import {saveReport} from '../src/core/storage.js';
import {getReportInput} from '../src/schemas.js';
import {getReport, type ToolContext} from '../src/tools.js';
import {asKv, FakeKv} from './fake_kv.js';

// Real traces of share(0, 0) on our splitter contracts on Testnet.
const traces = JSON.parse(readFileSync(new URL('./fixtures/splitter_traces.json', import.meta.url), 'utf8'));
const events = (name: string): xdr.DiagnosticEvent[] => traces[name].events.map((e: string) => xdr.DiagnosticEvent.fromXDR(e, 'base64'));

const u32 = (name: string) => ({name, type: xdr.ScSpecTypeDef.scSpecTypeU32()});
const splitter = (name: string): ScanResult => ({
	contractId: traces[name].contractId,
	bytecodeSize: 1,
	functions: [{name: 'share', params: [u32('total'), u32('parts')], hasReturn: true, outputs: []}],
	udtRegistry: new Map(),
	errorNames: new Map(name === 'cleanZeroParts' ? [[1, 'ZeroParts']] : []),
});

/** As the splitter: parts = 0 fails the way that contract fails, anything else succeeds. */
function run(name: 'cleanZeroParts' | 'vulnerableZeroParts', maxVectors = 50): Promise<FuzzReport> {
	vi.spyOn(SorobanRpc.Server.prototype, 'simulateTransaction').mockImplementation((async (tx: Transaction) => {
		const [operation] = tx.operations as unknown as Array<{func: xdr.HostFunction}>;
		const parts = scValToBigInt(operation!.func.invokeContract().args()[1]!);
		return parts === 0n
			? {_parsed: true, id: '1', latestLedger: 1, error: traces[name].error, events: events(name)}
			: {_parsed: true, id: '1', latestLedger: 1, results: [], transactionData: '', minResourceFee: '0'};
	}) as never);
	return runFuzz(splitter(name), {maxVectors, subrequestBudget: 1000, seed: 2026}, 'kyf-20261124T000000Z-0123456789ab', new Date('2026-11-24T00:00:00Z'));
}

async function stored(report: object & {reportId: string}) {
	const kv = new FakeKv();
	await saveReport(asKv(kv), 'alice', report);
	const as = (login: string): ToolContext => ({kv: asKv(kv), login});
	return {as, id: report.reportId};
}

const text = (result: Awaited<ReturnType<typeof getReport>>) => (result.content[0] as {text: string}).text;

afterEach(() => vi.restoreAllMocks());

describe('get_report format', () => {
	it('json is the default and is the stored report, untouched', async () => {
		const report = await run('vulnerableZeroParts');
		const {as, id} = await stored(report);
		const before = JSON.stringify(JSON.parse(JSON.stringify(report)), null, 2);
		expect(text(await getReport(as('alice'), {report_id: id}))).toBe(before);
		expect(text(await getReport(as('alice'), {report_id: id, format: 'json'}))).toBe(before);
	});

	it('accepts only json or markdown', () => {
		expect(getReportInput.safeParse({report_id: 'x', format: 'markdown'}).success).toBe(true);
		expect(getReportInput.safeParse({report_id: 'x', format: 'html'}).success).toBe(false);
	});

	it("refuses another user's report with the same error as json", async () => {
		const {as, id} = await stored(await run('vulnerableZeroParts'));
		const json = await getReport(as('bob'), {report_id: id});
		const markdown = await getReport(as('bob'), {report_id: id, format: 'markdown'});
		expect(markdown).toEqual(json);
		expect(markdown.isError).toBe(true);
		expect(text(markdown)).toMatch(/^Report not found/);
	});

	it('has no markdown for a scan report', async () => {
		const {as, id} = await stored({kind: 'scan', reportId: 'kyf-20261124T000000Z-0123456789ab'});
		const result = await getReport(as('alice'), {report_id: id, format: 'markdown'});
		expect(result.isError).toBe(true);
		expect(text(result)).toMatch(/only available for fuzz reports/);
	});
});

describe('markdown report', () => {
	it('of the vulnerable splitter: gate, the group, its command, coverage and notes', async () => {
		const report = await run('vulnerableZeroParts');
		const {as, id} = await stored(report);
		const markdown = text(await getReport(as('alice'), {report_id: id, format: 'markdown'}));
		const command = report.groupedFindings.groups[0]!.reproduce.command!;
		for (const part of [
			'## Gate: FAIL',
			report.gate.statement,
			PASS_MEANING,
			'4 findings grouped into 1.',
			'### 1. `share`',
			'- Vectors: 4',
			'- `total=0`, `parts=0` — 2 vectors: `total::ZERO`, `parts::ZERO`',
			`\`\`\`sh\n${command}\n\`\`\``,
			REPRODUCE_NOTE,
			GROUPING_NOTE,
			'| math | `share` | 6 | 6 | 2 | 0 | 4 | 0 | 0 | 0 |  |',
			'| access | all | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |  |',
			FAMILIES_NOTE,
			'- Network: testnet',
			'- Seed: 2026 (given)',
			'- Date: 2026-11-24T00:00:00.000Z',
		]) {
			expect(markdown).toContain(part);
		}
	});

	it('of the clean splitter: PASS with what it means, and the rejections by code and name', async () => {
		const markdown = reportMarkdown(await run('cleanZeroParts'));
		expect(markdown).toContain('## Gate: PASS');
		expect(markdown).toContain(PASS_MEANING);
		expect(markdown).toContain('0 findings grouped into 0.');
		expect(markdown).toContain('| math | `share` | 6 | 6 | 2 | 4 | 0 | 0 | 0 | 0 | `Contract#1 ZeroParts` x4 |');
		expect(markdown).not.toContain('```');
	});

	it('lists what was not executed and why', async () => {
		const markdown = reportMarkdown(await run('cleanZeroParts', 2));
		expect(markdown).toContain('## Gate: INCOMPLETE');
		expect(markdown).toContain('- math, `share`: 4 (the limit of 2 simulations was reached)');
	});

	it('of a report saved without the newer fields', async () => {
		const {groupedFindings: _g, gate: _gate, coverage, findings, ...rest} = await run('vulnerableZeroParts');
		const {families: _f, familiesNote: _n, ...oldCoverage} = coverage;
		const old = {...rest, coverage: oldCoverage, findings: findings.map(({reproduce: _r, inputs, ...f}) => ({...f, inputs: inputs.map(({value: _v, ...i}) => i)}))};
		const markdown = reportMarkdown(old);
		expect(markdown).toContain('saved without a gate decision');
		expect(markdown).toContain('4 finding(s). This report was saved without grouping.');
		expect(markdown).toContain('### 4. `share`');
		expect(markdown).toContain('(value not recorded)');
		expect(markdown).toContain('saved without coverage by family');
		expect(markdown).not.toContain('undefined');
	});
});

describe('markdown report with hostile text from the contract', () => {
	const evil = 'a`b```\n```\n# [x](http://evil.example) ![i](http://evil.example/p) <img src=x> | y';

	/** The vulnerable report with the hostile text everywhere the contract writes. */
	async function hostile() {
		const report = await run('vulnerableZeroParts');
		const group = report.groupedFindings.groups[0]!;
		group.functionName = evil;
		group.sentValues[0]!.values = [{param: evil, value: evil}];
		group.sentValues[0]!.vectorNames = [evil];
		group.reproduce = {command: 'stellar contract invoke -- share --parts=\'```\'', reason: evil, note: REPRODUCE_NOTE};
		const fn = report.coverage.families[0]!.functions[0]!;
		fn.functionName = evil;
		fn.contractErrors = [{code: 'Contract#1', errorName: evil, count: 4}];
		report.coverage.notEvaluated = [{functionName: evil, vectorName: evil, details: evil}];
		report.coverage.operationalErrors = [evil];
		return report;
	}

	/** What a renderer reads as Markdown: everything outside code blocks and code spans. */
	const prose = (markdown: string) => markdown.replace(/^(`{3,})sh\n.*\n\1$/gm, '').replace(/`[^`\n]*`/g, '');

	it('stays inside code: no links, images, HTML or headings of its own', async () => {
		const outside = prose(reportMarkdown(await hostile()));
		expect(outside).not.toMatch(/evil|\]\(|!\[|<img|`/);
		expect(outside.split('\n').filter(l => l.startsWith('# '))).toEqual(['# Kuyfi fuzz report']);
	});

	it('cannot break a table row or the fence of a command', async () => {
		const markdown = reportMarkdown(await hostile());
		const rows = markdown.split('\n').filter(l => l.startsWith('|'));
		for (const row of rows) expect(row.split('|')).toHaveLength(13);
		expect(markdown).toContain("````sh\nstellar contract invoke -- share --parts='```'\n````");
	});

	it('writes backticks and line breaks as escapes, and drops a command with line breaks', async () => {
		expect(inlineCode('a`\nb')).toBe('`a\\u{60}\\u{a}b`');
		expect(inlineCode('')).toBe('(empty)');
		const report = await run('vulnerableZeroParts');
		report.groupedFindings.groups[0]!.reproduce = {command: 'one\n```\nINJECTED', note: REPRODUCE_NOTE};
		const markdown = reportMarkdown(report);
		expect(markdown).toContain('Command left out');
		expect(markdown).not.toContain('INJECTED');
	});
});

describe('markdown report size', () => {
	it('cuts the values per group and says how many, never the gate, command or notes', async () => {
		const report = await run('vulnerableZeroParts');
		const group = report.groupedFindings.groups[0]!;
		group.sentValues = Array.from({length: 400}, (_, i) => ({values: [{param: 'total', value: `${i}`.padEnd(300, '9')}], count: 1, vectorNames: [`v${i}`]}));
		const markdown = reportMarkdown(report);
		expect(markdown.length).toBeLessThanOrEqual(MAX_MARKDOWN_CHARS);
		expect(markdown).toContain('- 380 more value set(s) omitted for size');
		expect(markdown).toContain('... (300 characters)');
		for (const part of [report.gate.statement, PASS_MEANING, group.reproduce.command!, REPRODUCE_NOTE, GROUPING_NOTE, FAMILIES_NOTE, report.disclaimer]) {
			expect(markdown).toContain(part);
		}

		const tiny = reportMarkdown(report, 10);
		expect(tiny).toContain('- 400 more value set(s) omitted for size');
		expect(tiny).toContain(report.gate.statement);
		expect(tiny).toContain(GROUPING_NOTE);
	});

	it('leaves a normal report whole', async () => {
		expect(reportMarkdown(await run('vulnerableZeroParts'))).not.toContain('omitted for size');
	});
});
