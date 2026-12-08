import type {FuzzReport} from './fuzz_runner.js';
import type {FindingGroup, SentValues} from './grouped_findings.js';

/** Above this, the values listed per group are cut. The gate, the commands and the notes never are. */
export const MAX_MARKDOWN_CHARS = 30_000;

export const PASS_MEANING =
	'PASS means that this run had no finding that counts against the gate. It does not mean the contract is secure.';

/** Value sets listed per group, tried in order until the text fits. */
const VALUE_LIMITS = [Infinity, 20, 5, 1, 0];
const MAX_VALUE_CHARS = 100;

type Coverage = FuzzReport['coverage'];
/** A stored report: one saved by an earlier version lacks the newer fields. */
type StoredFuzzReport = Omit<FuzzReport, 'gate' | 'groupedFindings' | 'coverage'> & {
	gate?: FuzzReport['gate'];
	groupedFindings?: FuzzReport['groupedFindings'];
	coverage: Partial<Coverage>;
};

const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const UNSAFE_IN_CODE = /[`\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/**
 * Text that comes from the contract, as an inline code span: nothing inside is
 * read as Markdown. Backticks and line breaks are written as escapes, so the
 * span cannot be closed from inside.
 */
export function inlineCode(text: string): string {
	const safe = text.replace(UNSAFE_IN_CODE, c => `\\u{${c.codePointAt(0)!.toString(16)}}`);
	return safe === '' ? '(empty)' : `\`${safe}\``;
}

/** A table cell: a pipe would start a new cell even inside code. */
const cell = (text: string) => inlineCode(text.replaceAll('|', String.raw`\u{7c}`));

/** The fence is longer than any run of backticks inside, so the content cannot close it. */
function codeBlock(command: string): string[] {
	if (HIDDEN.test(command)) return ['Command left out: it holds line breaks or hidden characters.'];
	const longest = Math.max(0, ...(command.match(/`+/g) ?? []).map(run => run.length));
	const fence = '`'.repeat(Math.max(3, longest + 1));
	return [`${fence}sh`, command, fence];
}

/** A report saved without grouping lists each finding on its own. */
function groupsOf(report: StoredFuzzReport): Array<Omit<FindingGroup, 'reproduce'> & {reproduce?: FindingGroup['reproduce']}> {
	if (report.groupedFindings) return report.groupedFindings.groups;
	return report.findings.map((f, i) => ({
		functionName: f.functionName,
		signal: f.signal,
		severity: f.severity,
		status: f.status,
		vectorCount: 1,
		sentValues: [{values: f.inputs ?? [], count: 1, vectorNames: [f.vectorName]}],
		reproduce: f.reproduce,
		findingIndexes: [i],
	}));
}

function valueLine({values, count, vectorNames}: SentValues, cut: boolean): string {
	const short = (v: string) => (cut && v.length > MAX_VALUE_CHARS ? `${v.slice(0, MAX_VALUE_CHARS)}... (${v.length} characters)` : v);
	const args = values.map(({param, value}) => (value === undefined ? `${inlineCode(param)} (value not recorded)` : inlineCode(`${param}=${short(value)}`)));
	const names = vectorNames.map(inlineCode).join(', ');
	return `- ${args.join(', ') || '(no arguments)'} — ${count} ${count === 1 ? 'vector' : 'vectors'}: ${names}`;
}

function gateSection({gate, findings, groupedFindings}: StoredFuzzReport): string[] {
	if (!gate) return ['## Gate', '', 'This report was saved without a gate decision.', '', PASS_MEANING];
	const counted = ['supported', ...(gate.includeHypotheses ? ['hypothesis'] : []), ...(gate.includeInconclusive ? ['inconclusive'] : [])];
	return [
		`## Gate: ${gate.decision}`,
		'',
		gate.statement,
		'',
		PASS_MEANING,
		'',
		`Statuses that count: ${counted.join(', ')}.`,
		...(findings.length > 0 && groupedFindings ? ['', `All findings of the run, counted or not: ${groupedFindings.summary}.`] : []),
	];
}

function findingsSection(report: StoredFuzzReport, limit: number): string[] {
	const {groupedFindings, findings} = report;
	const lines = ['## Findings', ''];
	if (findings.length === 0) return [...lines, groupedFindings ? `${groupedFindings.summary}.` : 'No findings in this run.'];
	lines.push(groupedFindings ? `${groupedFindings.summary}.` : `${findings.length} finding(s). This report was saved without grouping.`);

	const groups = groupsOf(report);
	for (const [i, group] of groups.entries()) {
		const shown = group.sentValues.slice(0, limit);
		const omitted = group.sentValues.length - shown.length;
		lines.push(
			'',
			`### ${i + 1}. ${inlineCode(group.functionName)}`,
			'',
			`- Signal: ${group.signal}`,
			`- Severity: ${group.severity}`,
			`- Status: ${group.status}`,
			`- Vectors: ${group.vectorCount}`,
			'',
			'Values sent:',
			'',
			...shown.map(s => valueLine(s, limit !== Infinity)),
			...(omitted > 0 ? [`- ${omitted} more value set(s) omitted for size; format "json" has them all.`] : []),
		);
		if (!group.reproduce) continue;
		lines.push('', 'Reproduce:', '', ...(group.reproduce.command === null ? ['No command can be written for it.'] : codeBlock(group.reproduce.command)));
		if (group.reproduce.reason) lines.push('', `Note on this command: ${inlineCode(group.reproduce.reason)}`);
	}

	const note = groups.find(g => g.reproduce)?.reproduce!.note;
	if (note) lines.push('', note);
	if (groupedFindings) lines.push('', groupedFindings.note);
	return lines;
}

function coverageSection({coverage}: StoredFuzzReport): string[] {
	const lines = ['## Coverage by family', ''];
	if (!coverage.families) return [...lines, 'This report was saved without coverage by family.'];

	const header = ['Family', 'Function', 'Generated', 'Executed', 'Accepted', 'Rejected by contract', 'VM error', 'Other rejection', 'No result', 'Not executed', 'Contract errors'];
	const row = (cells: Array<string | number>) => `| ${cells.join(' | ')} |`;
	lines.push(row(header), row(header.map(() => '---')));
	for (const family of coverage.families) {
		const counts = (c: (typeof family.functions)[number] | typeof family) => [
			c.generated,
			c.executed,
			c.accepted,
			c.rejected_by_contract,
			c.vm_error,
			c.rejected_other,
			c.no_result,
			c.notExecuted,
		];
		lines.push(row([family.family, 'all', ...counts(family), '']));
		for (const fn of family.functions) {
			const errors = fn.contractErrors.map(e => `${cell(e.errorName ? `${e.code} ${e.errorName}` : e.code)} x${e.count}`);
			lines.push(row([family.family, cell(fn.functionName), ...counts(fn), errors.join(', ')]));
		}
	}

	if (coverage.familiesNote) lines.push('', coverage.familiesNote);
	if (coverage.zeroBaseline) {
		lines.push('', '### Limited by a base value of 0', '', coverage.zeroBaselineNote ?? '', '');
		for (const {functionName, blocked, neverCombined} of coverage.zeroBaseline) {
			if (blocked) lines.push(`- ${inlineCode(functionName)}: ${blocked.vectors} vector(s) failed while ${blocked.params.map(inlineCode).join(', ')} held 0, which may be why.`);
			if (neverCombined) lines.push(`- ${inlineCode(functionName)}: no vector gave two of ${neverCombined.map(inlineCode).join(', ')} a non-zero value, so their combination (an overflow, for example) was not tested.`);
		}
	}

	return lines;
}

function notRunSection({coverage, execution}: StoredFuzzReport): string[] {
	const lines = ['## Not evaluated and not executed', '', '### Not evaluated', ''];
	const notEvaluated = coverage.notEvaluated ?? [];
	lines.push(...(notEvaluated.length === 0 ? ['None.'] : notEvaluated.map(v => `- ${inlineCode(`${v.functionName}::${v.vectorName}`)}: ${inlineCode(v.details)}`)));

	lines.push('', '### Not executed', '', execution.note ?? `${execution.vectorsNotRun} vector(s) not executed.`);
	for (const family of coverage.families ?? []) {
		for (const fn of family.functions) {
			if (fn.notExecuted > 0) lines.push(`- ${family.family}, ${inlineCode(fn.functionName)}: ${fn.notExecuted} (${fn.notExecutedReason})`);
			if (fn.no_result > 0) lines.push(`- ${family.family}, ${inlineCode(fn.functionName)}: ${fn.no_result} with no result (${(fn.noResultReasons ?? []).join('; ')})`);
		}
	}

	for (const error of coverage.operationalErrors ?? []) lines.push(`- Operational error: ${inlineCode(error)}`);
	for (const kind of coverage.notRun ?? []) lines.push(`- Never run by this server: ${kind}`);
	return lines;
}

function runSection({target, seed, generatedAt, reportId, mode}: StoredFuzzReport): string[] {
	return [
		'## Run',
		'',
		`- Network: ${target.network}`,
		`- Contract: ${inlineCode(target.contractId)}`,
		`- Seed: ${seed ? `${seed.value} (${seed.generated ? 'generated' : 'given'})` : 'not recorded'}`,
		`- Date: ${generatedAt}`,
		`- Mode: ${mode} (no transaction is sent)`,
		`- Report: ${inlineCode(reportId)}`,
	];
}

/** The stored fuzz report as Markdown. */
export function reportMarkdown(report: unknown, maxChars = MAX_MARKDOWN_CHARS): string {
	const stored = report as StoredFuzzReport;
	const render = (limit: number) =>
		[
			'# Kuyfi fuzz report',
			'',
			...gateSection(stored),
			'',
			...findingsSection(stored, limit),
			'',
			...coverageSection(stored),
			'',
			...notRunSection(stored),
			'',
			...runSection(stored),
			...(stored.disclaimer ? ['', stored.disclaimer] : []),
			'',
		].join('\n');

	let text = '';
	for (const limit of VALUE_LIMITS) {
		text = render(limit);
		if (text.length <= maxChars) break;
	}

	return text;
}
