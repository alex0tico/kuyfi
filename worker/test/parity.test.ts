import {spawnSync} from 'node:child_process';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {describe, expect, it} from 'vitest';
// @ts-expect-error plain script without type declarations
import {compareReports} from '../scripts/parity.mjs';

const inputs = [{param: 'value', rule: 'attack:MAX_I128', source: 'type_boundary', seeded: false}];
const target = {contractId: 'CEXAMPLE', network: 'testnet'};
const byStatus = {supported: 0, hypothesis: 0, inconclusive: 1};
const accepted = {functionName: 'set', vectorName: 'value::ZERO', signal: 'SECURE', inputs};
const failed = {functionName: 'set', vectorName: 'value::MAX', signal: 'UNEXPECTED_ERROR', inputs};
const access = {functionName: 'set', vectorName: 'UNAUTHORIZED_CALL', signal: 'NOT_EVALUATED', inputs};
const finding = {functionName: 'set', vectorName: 'value::MAX', signal: 'UNEXPECTED_ERROR', severity: 'MEDIUM', status: 'inconclusive'};

/** The same run, written the way each side writes it. */
const example = () =>
	structuredClone({
		cli: {
			seed: {value: 7, generated: false},
			target,
			execution: {vectorsExecuted: 3},
			summary: {totalFindings: 1, byStatus},
			findings: [{id: 'KYF-001', ...finding}],
			provenance: {invocations: [accepted, failed, access].map(v => ({...v, mode: 'simulation'}))},
			coverage: {functionsWithZeroInvocations: [], notEvaluated: [access], operationalErrors: []},
			gate: {
				exitCode: 3,
				reasons: ['--fail-on-incomplete: 1 vector(s) not evaluated; 1 inconclusive finding(s)'],
				incomplete: ['1 vector(s) not evaluated', '1 inconclusive finding(s)'],
			},
		},
		mcp: {
			seed: {value: 7, generated: false},
			target,
			execution: {vectorsExecuted: 3, vectorsNotRun: 0},
			verdict: '1 finding(s)',
			summary: {totalFindings: 1, byStatus, noFinding: 1, notEvaluated: 1, operationalErrors: 0},
			// A different id and order: vectors are matched by function + vector.
			findings: [{id: 'KYF-009', ...finding}],
			invocations: [access, failed, accepted],
			coverage: {notEvaluated: [access], operationalErrors: [] as string[], notRun: ['call-order sequences']},
		},
	});

const whats = (list: Array<{what: string}>) => list.map(d => d.what);

describe('parity comparator', () => {
	it('equal reports: parity, with the verdict marked as expected and absent data listed', () => {
		const {cli, mcp} = example();
		const result = compareReports(cli, mcp);
		expect(result.differences).toEqual([]);
		expect(result.parity).toBe(true);
		expect(whats(result.expected)).toEqual(['verdict']);
		expect(result.missing.join('\n')).toContain('sent value: absent in at least one report for 3 of 3 inputs');
	});

	it('a different signal and rule on one vector is reported against that function + vector', () => {
		const {cli, mcp} = example();
		mcp.invocations[2] = {...accepted, signal: 'PRECONDITION_FAIL', inputs: [{...inputs[0]!, rule: 'baseline'}]};
		const result = compareReports(cli, mcp);
		expect(result.parity).toBe(false);
		expect(whats(result.differences)).toEqual(['set::value::ZERO signal', 'set::value::ZERO inputs (provenance)']);
	});

	it('reports a vector and finding that only one side has, and different severity, seed and context keys', () => {
		const {cli, mcp} = example();
		mcp.seed.value = 8;
		mcp.findings[0]!.severity = 'LOW';
		mcp.invocations.shift();
		Object.assign(cli, {campaign: {contextKeysUsed: ['roles.admin'], contextKeysUnused: [], refusedByBudget: 0}});
		const found = whats(compareReports(cli, mcp).differences);
		expect(found).toEqual(expect.arrayContaining(['seed', 'vectors executed', 'set::value::MAX finding severity', 'context keys used']));
	});

	it('an exit 3 for any other reason, or an exit 2, is a difference and not expected', () => {
		for (const gate of [
			{exitCode: 3, incomplete: ['1 vector(s) not evaluated', 'vector budget exhausted']},
			{exitCode: 2, incomplete: ['1 inconclusive finding(s)']},
		]) {
			const {cli, mcp} = example();
			const result = compareReports({...cli, gate}, mcp);
			expect(whats(result.differences)).toEqual(['verdict']);
			expect(result.expected).toEqual([]);
		}
	});

	it('as a command: exit 0 on parity, 1 on differences, 2 when the files are swapped', () => {
		const dir = mkdtempSync(join(tmpdir(), 'parity-'));
		try {
			const {cli, mcp} = example();
			const write = (name: string, value: unknown) => {
				writeFileSync(join(dir, name), JSON.stringify(value));
				return join(dir, name);
			};
			const a = write('cli.json', cli);
			const b = write('mcp.json', mcp);
			const c = write('other.json', {...mcp, seed: {value: 8}});
			const script = fileURLToPath(new URL('../scripts/parity.mjs', import.meta.url));
			const status = (...files: string[]) => spawnSync(process.execPath, [script, ...files]).status;
			expect([status(a, b), status(a, c), status(b, a)]).toEqual([0, 1, 2]);
		} finally {
			rmSync(dir, {recursive: true, force: true});
		}
	});
});

describe('parity comparator with the sent value on one side only', () => {
	const withValue = (list: Array<{inputs: object[]}>) => list.map(v => ({...v, inputs: v.inputs.map(i => ({...i, value: '170141183460469231731687303715884105727'}))}));

	it('reports no difference when only the MCP report carries values', () => {
		const {cli, mcp} = example();
		mcp.invocations = withValue(mcp.invocations) as typeof mcp.invocations;
		const result = compareReports(cli, mcp);
		expect(result.parity).toBe(true);
		expect(result.differences).toEqual([]);
		expect(result.missing.join('\n')).toContain('sent value: absent in at least one report for 3 of 3 inputs');
	});
});
