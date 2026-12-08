import type {ParsedResult} from './result_parser.js';
import type {DiagnosticTraceAnalysis} from './trace_analyzer.js';

/** The CLI's names (VECTOR_FAMILIES). The Worker runs no call_order: a simulation keeps no state between calls. */
export type VectorFamily = 'math' | 'access' | 'fee' | 'liquidity';

export type OutcomeCategory = 'accepted' | 'rejected_by_contract' | 'vm_error' | 'rejected_other' | 'not_run';

/** What one call did. `result`, `blockedBy` and `code` are the CLI's outcome, field for field. */
export interface VectorOutcome {
	category: OutcomeCategory;
	result: 'accepted' | 'rejected' | 'not_run';
	/** Category of the last error of the trace ('none' when it shows no error). */
	blockedBy?: string;
	/** Its code, e.g. `Contract#1` or `scecArithDomain`. */
	code?: string | null;
	/** Why the call did not run, or why a contract error is not counted as this contract's rejection. */
	reason?: string;
}

const NESTED_REASON = 'the contract error may come from a nested call, so it is not counted as a rejection by this contract';

/**
 * Whether the final contract error is the invoked contract's own. With nested
 * calls it must be emitted by the root, every nested call must have returned
 * (a failed one may be where the error started) and no other contract may have
 * raised the same code. When in doubt the answer is no.
 */
function raisedByRoot({errors, callFrames, rootCall, nestedCallCount}: DiagnosticTraceAnalysis): boolean {
	if (nestedCallCount === 0) return true;
	const last = errors.at(-1)!;
	const root = rootCall?.contractId;
	if (!root || last.contractId !== root) return false;
	if (callFrames.filter(f => f.kind === 'fn_return').length < nestedCallCount) return false;
	return !errors.some(e => e.category === 'CONTRACT' && e.code === last.code && e.contractId !== root);
}

/** Port of vectorOutcome() in the CLI's reporter.ts, plus `category` and `reason`. */
export function vectorOutcome({rawErrorCode, details, evidence}: Pick<ParsedResult, 'rawErrorCode' | 'details' | 'evidence'>): VectorOutcome {
	const notRun = (reason: string): VectorOutcome => ({category: 'not_run', result: 'not_run', reason});
	if (rawErrorCode === 'TIMEOUT') return notRun('timeout');
	if (rawErrorCode === 'EXCEPTION') {
		// The SDK throws this while building the transaction: the call never left.
		return notRun(details.includes('XDR Write Error') ? 'not serializable: an argument cannot be encoded' : 'operational error: tool or network failure');
	}

	if (evidence.success) return {category: 'accepted', result: 'accepted'};

	const last = evidence.trace.errors.at(-1);
	const rejected = {result: 'rejected' as const, blockedBy: last?.category ?? 'none', code: last?.code ?? null};
	if (last?.category === 'WASM_VM') return {category: 'vm_error', ...rejected};
	if (last?.category !== 'CONTRACT') return {category: 'rejected_other', ...rejected};
	return raisedByRoot(evidence.trace) ? {category: 'rejected_by_contract', ...rejected} : {category: 'rejected_other', ...rejected, reason: NESTED_REASON};
}
