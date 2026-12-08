#!/usr/bin/env node
/**
 * Compares a CLI SecurityReport (`kuyfi <contract> --json`) with an MCP fuzz
 * report of the same contract. Vectors are matched by function + vector name,
 * never by finding id (the CLI sorts its findings by severity).
 *
 * Usage: node scripts/parity.mjs <cli.json> <mcp.json>
 * Exit: 0 no differences, 1 differences, 2 the files cannot be compared.
 */
import {readFileSync, realpathSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

/** The CLI's reasons for exit 3 that the MCP, which has no gate, is expected not to share. */
const EXPECTED_INCOMPLETE = [/^\d+ vector\(s\) not evaluated$/, /^\d+ inconclusive finding\(s\)$/, /^function\(s\) without invocations: /];

const key = v => `${v.functionName}::${v.vectorName}`;
const sorted = values => [...new Set(values)].sort();
/** JSON with sorted object keys, so field order never counts as a difference. */
const canonical = value =>
	JSON.stringify(value, (_, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort()) : v)) ?? 'absent';

function groupByKey(list) {
	const groups = new Map();
	for (const item of list) groups.set(key(item), [...(groups.get(key(item)) ?? []), item]);
	return groups;
}

export function compareReports(cli, mcp) {
	if (!Array.isArray(cli?.provenance?.invocations)) throw new Error('The first file is not a CLI report with provenance.invocations.');
	if (!Array.isArray(mcp?.invocations)) throw new Error('The second file is not an MCP fuzz report with invocations.');

	const differences = [];
	const expected = [];
	const missing = [];
	const same = (what, a, b) => {
		if (canonical(a) !== canonical(b)) differences.push({what, cli: a, mcp: b});
	};
	const sameSet = (what, a, b) => {
		const onlyCli = sorted(a).filter(x => !b.includes(x));
		const onlyMcp = sorted(b).filter(x => !a.includes(x));
		if (onlyCli.length > 0 || onlyMcp.length > 0) differences.push({what, onlyCli, onlyMcp});
	};

	same('contract', cli.target?.contractId, mcp.target?.contractId);
	same('network', cli.target?.network, mcp.target?.network);
	if (cli.seed && mcp.seed) same('seed', cli.seed.value, mcp.seed.value);
	else missing.push(`seed: not in the ${cli.seed ? 'MCP' : 'CLI'} report`);

	const cliRuns = cli.provenance.invocations;
	const mcpRuns = mcp.invocations;
	// Deliberate departures of the MCP, by function::vector. Each one also moves a count.
	const relabelled = new Set();
	const unserializable = new Set();
	const departure = (a, b) => {
		if (b.signal !== 'NOT_EVALUATED') return null;
		if (a.signal === 'SECURE' && b.family === 'access' && b.outcome?.result === 'rejected') {
			relabelled.add(key(b));
			return 'access vector rejected before reaching the access control: the MCP does not call it SECURE';
		}

		if (a.signal === 'OPERATIONAL_ERROR' && b.outcome?.reason?.startsWith('not serializable')) {
			unserializable.add(key(b));
			return 'an argument XDR cannot carry: the MCP calls it not evaluable, not an operational error';
		}

		return null;
	};
	sameSet('functions invoked', cliRuns.map(v => v.functionName), mcpRuns.map(v => v.functionName));
	missing.push('function list: the MCP report does not list the contract functions, so only invoked functions are compared');

	// Vectors, matched by function + vector.
	const cliByKey = groupByKey(cliRuns);
	const mcpByKey = groupByKey(mcpRuns);
	sameSet('vectors executed', [...cliByKey.keys()], [...mcpByKey.keys()]);
	let withoutValue = 0;
	let inputCount = 0;
	let vectorCount = 0;
	const without = {family: 0, outcome: 0};
	/** The CLI's outcome fields; the MCP adds a category and a reason of its own. */
	const shared = ({result, blockedBy, code}) => ({result, blockedBy, code});
	for (const [name, a] of cliByKey) {
		const b = mcpByKey.get(name);
		if (!b) continue;
		same(`${name} times executed`, a.length, b.length);
		for (let i = 0; i < Math.min(a.length, b.length); i++) {
			const why = departure(a[i], b[i]);
			if (why) expected.push({what: `${name} signal`, cli: a[i].signal, mcp: b[i].signal, why});
			else same(`${name} signal`, a[i].signal, b[i].signal);
			// Like the sent value: compared only when both reports carry it.
			vectorCount++;
			for (const [field, view] of [['family', v => v], ['outcome', shared]]) {
				if (a[i][field] === undefined || b[i][field] === undefined) without[field]++;
				else same(`${name} ${field}`, view(a[i][field]), view(b[i][field]));
			}
			const x = a[i].inputs ?? [];
			const y = b[i].inputs ?? [];
			// The sent value is compared only when both reports carry it.
			const provenance = ({value, ...rest}) => rest;
			same(`${name} inputs (provenance)`, x.map(provenance), y.map(provenance));
			for (let j = 0; j < Math.min(x.length, y.length); j++) {
				inputCount++;
				if (x[j].value === undefined || y[j].value === undefined) withoutValue++;
				else same(`${name} value of ${x[j].param}`, x[j].value, y[j].value);
			}
		}
	}

	for (const [field, count] of Object.entries(without)) {
		if (count > 0) missing.push(`${field}: absent in at least one report for ${count} of ${vectorCount} vectors, so not compared`);
	}
	if (withoutValue > 0) missing.push(`sent value: absent in at least one report for ${withoutValue} of ${inputCount} inputs, so not compared`);

	// Severity and status only exist on findings.
	const cliFindings = groupByKey(cli.findings ?? []);
	const mcpFindings = groupByKey(mcp.findings ?? []);
	sameSet('findings', [...cliFindings.keys()], [...mcpFindings.keys()]);
	for (const [name, a] of cliFindings) {
		const b = mcpFindings.get(name);
		if (!b) continue;
		for (const field of ['signal', 'severity', 'status']) same(`${name} finding ${field}`, a.map(f => f[field]), b.map(f => f[field]));
	}

	// Context keys: a report with no context block used none.
	for (const [what, cliField, mcpField] of [
		['context keys used', 'contextKeysUsed', 'keysUsed'],
		['context keys unused', 'contextKeysUnused', 'keysUnused'],
	]) {
		sameSet(what, cli.campaign?.[cliField] ?? [], mcp.context?.[mcpField] ?? []);
	}

	const cliNotEvaluated = cli.coverage?.notEvaluated ?? [];
	const cliOperational = cli.coverage?.operationalErrors ?? [];
	same('count: vectors executed', cli.execution?.vectorsExecuted, mcp.execution?.vectorsExecuted);
	same('count: vectors not run (limit)', cli.campaign?.refusedByBudget ?? 0, mcp.execution?.vectorsNotRun);
	same('count: findings', cli.summary?.totalFindings, mcp.summary?.totalFindings);
	same('count: findings by status', cli.summary?.byStatus, mcp.summary?.byStatus);
	// Counts the departures move, compared after moving the CLI's the same way.
	for (const [what, a, b, moved] of [
		['no finding', cliRuns.filter(v => v.signal === 'SECURE' || v.signal === 'PRECONDITION_FAIL').length, mcp.summary?.noFinding, -relabelled.size],
		['not evaluated', cliNotEvaluated.length, mcp.summary?.notEvaluated, relabelled.size + unserializable.size],
		['operational errors', cliOperational.length, mcp.summary?.operationalErrors, -unserializable.size],
	]) {
		if (moved !== 0 && a + moved === b) expected.push({what: `count: ${what}`, cli: a, mcp: b, why: 'follows from the vectors above'});
		else same(`count: ${what}`, a, b);
	}

	const departed = name => relabelled.has(name) || unserializable.has(name);
	sameSet('coverage: not evaluated', cliNotEvaluated.map(key), (mcp.coverage?.notEvaluated ?? []).map(key).filter(n => !departed(n)));
	// The MCP writes these as "function::vector: detail", or "function/family: detail" when a whole fuzzer failed.
	sameSet(
		'coverage: operational errors',
		cliOperational.map(key).filter(n => !unserializable.has(n)),
		(mcp.coverage?.operationalErrors ?? []).map(line => line.split(/: /)[0]),
	);
	const idle = cli.coverage?.functionsWithZeroInvocations ?? [];
	sameSet('coverage: functions without invocations that the MCP did invoke', [], idle.filter(n => mcpRuns.some(v => v.functionName === n)));
	missing.push('coverage.functionsWithZeroInvocations: not in the MCP report');
	if (mcp.coverage?.notRun?.length > 0) missing.push(`coverage.notRun: not in the CLI report (MCP: ${mcp.coverage.notRun.join('; ')})`);

	// Verdict: the CLI has a gate with an exit code; the MCP only describes the run.
	const gate = cli.gate;
	if (!gate) {
		missing.push('CLI verdict: the report has no gate block (run the CLI with --fail-on-incomplete)');
	} else if (gate.exitCode !== 0) {
		const verdict = {what: 'verdict', cli: `exit ${gate.exitCode}: ${(gate.reasons ?? []).join(' | ')}`, mcp: mcp.verdict};
		const reasons = gate.incomplete ?? [];
		const isExpected = gate.exitCode === 3 && reasons.length > 0 && reasons.every(r => EXPECTED_INCOMPLETE.some(p => p.test(r)));
		(isExpected ? expected : differences).push(verdict);
	}

	return {parity: differences.length === 0, differences, expected, missing};
}

export function formatResult({parity, differences, expected, missing}) {
	const show = d => ('onlyCli' in d ? `${d.what}: only CLI ${JSON.stringify(d.onlyCli)}, only MCP ${JSON.stringify(d.onlyMcp)}` : `${d.what}: CLI ${canonical(d.cli)}, MCP ${canonical(d.mcp)}${d.why ? ` (${d.why})` : ''}`);
	const section = (title, lines) => [`${title} (${lines.length})`, ...lines.map(l => `  - ${l}`)];
	return [
		parity ? 'PARITY: no differences' : 'PARITY: differences found',
		...section('Differences', differences.map(show)),
		...section('Expected differences', expected.map(show)),
		...section('Missing data (not compared)', missing),
	].join('\n');
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		const files = process.argv.slice(2);
		if (files.length !== 2) throw new Error('Usage: node scripts/parity.mjs <cli.json> <mcp.json>');
		const result = compareReports(...files.map(f => JSON.parse(readFileSync(f, 'utf8'))));
		console.log(formatResult(result));
		process.exitCode = result.parity ? 0 : 1;
	} catch (error) {
		console.error(error.message);
		process.exitCode = 2;
	}
}
