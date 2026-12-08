import type {VectorFamily, VectorOutcome} from './outcome.js';

const FAMILIES: VectorFamily[] = ['math', 'access', 'fee', 'liquidity'];

export const FAMILIES_NOTE =
	"A vector rejected by the contract's own validation did not reach the logic behind that check, so that part of the contract was explored less.";

/** What the run limit did to one function in one family: the counters behind `execution`. */
export interface VectorTally {
	functionName: string;
	family: VectorFamily;
	executed: number;
	notExecuted: number;
}

export interface OutcomeRow {
	functionName: string;
	family: VectorFamily;
	outcome: VectorOutcome;
}

/** Counts of a group of vectors. generated = executed + notExecuted; executed = the five results. */
function count(tallies: VectorTally[], rows: OutcomeRow[], limit: number) {
	const executed = tallies.reduce((sum, t) => sum + t.executed, 0);
	const notExecuted = tallies.reduce((sum, t) => sum + t.notExecuted, 0);
	const of = (category: VectorOutcome['category']) => rows.filter(r => r.outcome.category === category).length;
	const results = {
		accepted: of('accepted'),
		rejected_by_contract: of('rejected_by_contract'),
		vm_error: of('vm_error'),
		rejected_other: of('rejected_other'),
	};
	// Counted as executed, yet the call produced nothing about the contract.
	const noResult = executed - Object.values(results).reduce((sum, n) => sum + n, 0);
	const reasons = [...new Set(rows.flatMap(r => (r.outcome.category === 'not_run' ? [r.outcome.reason!] : [])))];
	return {
		generated: executed + notExecuted,
		executed,
		...results,
		no_result: noResult,
		...(noResult > 0 ? {noResultReasons: reasons.length > 0 ? reasons : ['the fuzzer stopped: see operationalErrors']} : {}),
		notExecuted,
		...(notExecuted > 0 ? {notExecutedReason: `the limit of ${limit} simulations was reached`} : {}),
	};
}

/** The contract's own rejections, by error code. */
function contractErrors(rows: OutcomeRow[]) {
	const byCode = new Map<string, {code: string; errorName?: string; count: number}>();
	for (const {outcome} of rows) {
		if (outcome.category !== 'rejected_by_contract') continue;
		const code = outcome.code!;
		const entry = byCode.get(code) ?? {code, ...(outcome.errorName ? {errorName: outcome.errorName} : {}), count: 0};
		entry.count++;
		byCode.set(code, entry);
	}

	return [...byCode.values()];
}

/** Every family, also one that generated nothing, with its functions. */
export function familyCoverage(tallies: VectorTally[], rows: OutcomeRow[], limit: number) {
	return FAMILIES.map(family => {
		const ofFamily = tallies.filter(t => t.family === family);
		const familyRows = rows.filter(r => r.family === family);
		const functions = ofFamily
			.filter(t => t.executed + t.notExecuted > 0)
			.map(t => {
				const own = familyRows.filter(r => r.functionName === t.functionName);
				return {functionName: t.functionName, ...count([t], own, limit), contractErrors: contractErrors(own)};
			});
		return {family, ...count(ofFamily, familyRows, limit), functions};
	});
}
