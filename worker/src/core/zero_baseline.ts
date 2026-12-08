import {isPermissionError} from './outcome.js';
import type {VectorOutcome} from './outcome.js';
import type {ScanResult} from './scanner.js';

export const ZERO_BASELINE_NOTE =
	'Each vector changes one argument and keeps the others at a base value, which is 0 for integers. A base 0 can make a call fail before it reaches the logic, and arguments are never combined.';

const INTEGERS = new Set(['U32', 'I32', 'U64', 'I64', 'U128', 'I128', 'U256', 'I256', 'Timepoint', 'Duration'].map(n => `scSpecType${n}`));

export interface ZeroBaseline {
	functionName: string;
	/** Vectors that failed while an integer argument held its base 0 and the argument they changed was not 0 itself. */
	blocked?: {params: string[]; vectors: number};
	/** Integer arguments that no executed vector set away from 0 at the same time, so their interaction (an overflow of a product) was not tested. */
	neverCombined?: string[];
}

interface Row {
	functionName: string;
	inputs: Array<{param: string; rule: string; value?: string}>;
	outcome: VectorOutcome;
}

/** Where the base 0 limited what this run could test, per function. */
export function zeroBaselineNotes(scan: ScanResult, rows: Row[]): ZeroBaseline[] {
	return scan.functions.flatMap(fn => {
		const integers = new Set(fn.params.filter(p => INTEGERS.has((p.type as {switch(): {name: string}}).switch().name)).map(p => p.name));
		const own = rows.filter(r => r.functionName === fn.name && r.outcome.result !== 'not_run');
		const zeroBase = (r: Row) => r.inputs.filter(i => integers.has(i.param) && i.rule === 'baseline' && i.value === '0').map(i => i.param);
		// A vector that sends a 0 of its own may fail because of it, so it says nothing about the base one.
		const sendsOwnZero = (r: Row) => r.inputs.some(i => integers.has(i.param) && i.rule !== 'baseline' && i.value === '0');
		const refusedCaller = (r: Row) => r.outcome.blockedBy === 'AUTH' || isPermissionError(r.outcome.errorName ?? '');
		const blocked = own.filter(r => r.outcome.result === 'rejected' && zeroBase(r).length > 0 && !sendsOwnZero(r) && !refusedCaller(r));
		const combined = own.some(r => r.inputs.filter(i => integers.has(i.param) && i.value !== undefined && i.value !== '0').length > 1);
		const note: ZeroBaseline = {
			functionName: fn.name,
			...(blocked.length > 0 ? {blocked: {params: [...new Set(blocked.flatMap(zeroBase))], vectors: blocked.length}} : {}),
			...(own.length > 0 && integers.size > 1 && !combined ? {neverCombined: [...integers]} : {}),
		};
		return note.blocked || note.neverCombined ? [note] : [];
	});
}
