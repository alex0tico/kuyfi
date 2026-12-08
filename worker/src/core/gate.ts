import type {Severity, VulnerabilitySignal} from './result_parser.js';

export type GateDecision = 'PASS' | 'FAIL' | 'INCOMPLETE';
export const FAIL_ON_LEVELS = ['info', 'low', 'medium', 'high', 'critical'] as const satisfies ReadonlyArray<Lowercase<Severity>>;
export type FailOn = (typeof FAIL_ON_LEVELS)[number];
type Status = 'supported' | 'hypothesis' | 'inconclusive';

export const DEFAULT_FAIL_ON: FailOn = 'medium';

/** The vector names of fuzzer_access.ts, the ones that test who is allowed to call. */
export const ACCESS_VECTORS = new Set(['UNAUTHORIZED_CALL', 'REINIT_ATTACK', 'SELF_CALL_ATTACK', 'UNAUTHORIZED_ADDR_CALL']);

/** The incomplete cause of a run that executed nothing. */
export const NO_VECTOR_CAUSE = 'no vector was executed';

const RANK: Record<FailOn, number> = {info: 0, low: 1, medium: 2, high: 3, critical: 4};

export interface GateSettings {
	/** A counted finding at this severity or higher fails the gate. */
	failOn?: FailOn;
	/** Supported findings always count; these two only when asked. */
	includeHypotheses?: boolean;
	includeInconclusive?: boolean;
}

interface VectorRef {
	functionName: string;
	vectorName: string;
}

interface GateFinding extends VectorRef {
	severity: Severity;
	status: Status;
}

/** The parts of a fuzz report the decision reads. */
export interface GateInput {
	findings: GateFinding[];
	invocations: Array<VectorRef & {signal: VulnerabilitySignal | 'OPERATIONAL_ERROR'}>;
	summary: {noFinding: number};
	execution: {vectorsExecuted: number};
	/** Why the run is incomplete, worked out by the runner (incompleteCauses); empty when it is complete. */
	incomplete: string[];
}

const ref = ({functionName, vectorName}: VectorRef): VectorRef => ({functionName, vectorName});
const pick = ({functionName, vectorName, severity, status}: GateFinding): GateFinding => ({functionName, vectorName, severity, status});

/**
 * FAIL: a counted finding reaches failOn. Otherwise INCOMPLETE: the runner gave
 * at least one cause. Otherwise PASS.
 * NOT_EVALUATED is how simulation works, so it is listed but never changes the
 * decision. Unlike the CLI, inconclusive findings do not make a run incomplete.
 */
export function evaluateGate(input: GateInput, settings: GateSettings = {}) {
	const {failOn = DEFAULT_FAIL_ON, includeHypotheses = false, includeInconclusive = false} = settings;
	const counted = new Set<Status>(['supported']);
	if (includeHypotheses) counted.add('hypothesis');
	if (includeInconclusive) counted.add('inconclusive');
	const fails = (f: GateFinding) => counted.has(f.status) && RANK[f.severity.toLowerCase() as FailOn] >= RANK[failOn];

	const failing = input.findings.filter(fails).map(pick);
	const belowGate = input.findings.filter(f => !fails(f)).map(pick);
	const notEvaluated = input.invocations.filter(i => i.signal === 'NOT_EVALUATED').map(ref);

	const {incomplete} = input;

	const decision: GateDecision = failing.length > 0 ? 'FAIL' : incomplete.length > 0 ? 'INCOMPLETE' : 'PASS';

	// "No finding in this run" is all a vector without a finding shows: never worded as protection.
	const sentences = [
		`${decision}: ${failing.length} finding(s) count against fail_on ${failOn}.`,
		input.execution.vectorsExecuted === 0
			? '0 vector(s) executed.'
			: `${input.execution.vectorsExecuted} vector(s) executed, ${input.summary.noFinding} with no finding in this run.`,
	];
	if (belowGate.length > 0) sentences.push(`${belowGate.length} finding(s) do not count against this gate.`);
	// "0 vector(s) executed" above already says it: the statement does not repeat that cause.
	const causes = incomplete.filter(c => c !== NO_VECTOR_CAUSE);
	if (causes.length > 0) sentences.push(`The run is incomplete: ${causes.join('; ')}.`);
	const access = notEvaluated.filter(v => ACCESS_VECTORS.has(v.vectorName)).length;
	if (access > 0) sentences.push(`Authorization was not evaluated: a simulation cannot show whether ${access} access vector(s) would be rejected for lack of permission.`);
	const other = notEvaluated.length - access;
	if (other > 0) sentences.push(`Some vectors were not evaluated (${other}).`);

	return {
		decision,
		failOn,
		includeHypotheses,
		includeInconclusive,
		statement: sentences.join(' '),
		failing,
		/** Findings that did not count: below failOn, or a status that was not asked for. */
		notCounted: belowGate,
		/** Listed in every decision; empty does not mean authorization was verified. */
		notEvaluated,
		incomplete,
	};
}

export type Gate = ReturnType<typeof evaluateGate>;
