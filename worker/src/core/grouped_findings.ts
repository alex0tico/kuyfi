import type {Reproduce} from './reproduce.js';
import type {DiagnosticTraceAnalysis} from './trace_analyzer.js';

export const GROUPING_NOTE =
	'Findings are grouped by their execution trace, so two different errors that produce the same trace could end up in the same group.';

/** What grouping reads of a finding. */
export interface GroupableFinding {
	functionName: string;
	vectorName: string;
	signal: string;
	severity: string;
	status: string;
	inputs: Array<{param: string; value?: string}>;
	reproduce: Reproduce;
}

/** One set of arguments and the vectors that sent it. */
export interface SentValues {
	/** An argument the CLI cannot write has no value. */
	values: Array<{param: string; value?: string}>;
	count: number;
	vectorNames: string[];
}

export interface FindingGroup {
	functionName: string;
	signal: string;
	severity: string;
	status: string;
	vectorCount: number;
	sentValues: SentValues[];
	/** Of the first finding that has a command, otherwise of the first one. */
	reproduce: Reproduce;
	/** Positions in `findings`. */
	findingIndexes: number[];
}

/**
 * Calls, errors and location of a trace, or null when there is nothing to
 * compare: no recorded error, or events that could not all be decoded.
 */
function traceKey(trace: DiagnosticTraceAnalysis): string | null {
	if (trace.errors.length === 0 || trace.malformed) return null;
	return JSON.stringify([
		trace.callFrames.map(f => [f.kind, f.contractId, f.functionName]),
		trace.errors.map(e => [e.category, e.code, e.contractId]),
		trace.failureLocation,
	]);
}

/** Identical argument sets once, with their count. Unknown values are never taken as identical. */
function sentValues(findings: GroupableFinding[]): SentValues[] {
	const found = new Map<string, SentValues>();
	for (const [i, f] of findings.entries()) {
		const values = f.inputs.map(({param, value}) => ({param, ...(value === undefined ? {} : {value})}));
		const key = values.every(v => v.value !== undefined) ? JSON.stringify(values) : `#${i}`;
		const entry = found.get(key) ?? {values, count: 0, vectorNames: []};
		entry.count++;
		entry.vectorNames.push(f.vectorName);
		found.set(key, entry);
	}

	return [...found.values()];
}

/** `traces[i]` is the trace of `findings[i]`. The findings themselves are not touched. */
export function groupFindings(findings: GroupableFinding[], traces: DiagnosticTraceAnalysis[]) {
	const byKey = new Map<string, number[]>();
	for (const [i, f] of findings.entries()) {
		const trace = traceKey(traces[i]!);
		const key = trace === null ? `#${i}` : JSON.stringify([f.functionName, f.signal, f.severity, f.status, trace]);
		byKey.set(key, [...(byKey.get(key) ?? []), i]);
	}

	const groups: FindingGroup[] = [...byKey.values()].map(findingIndexes => {
		const members = findingIndexes.map(i => findings[i]!);
		const {functionName, signal, severity, status} = members[0]!;
		const {reproduce} = members.find(f => f.reproduce.command !== null) ?? members[0]!;
		return {functionName, signal, severity, status, vectorCount: members.length, sentValues: sentValues(members), reproduce, findingIndexes};
	});

	return {
		summary: `${findings.length} ${findings.length === 1 ? 'finding' : 'findings'} grouped into ${groups.length}`,
		note: GROUPING_NOTE,
		groups,
	};
}
