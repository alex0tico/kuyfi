import type {CliArg} from './cli_args.js';
import {ACCESS_VECTORS} from './gate.js';

/** How to repeat one finding by hand. */
export interface Reproduce {
	/** A `stellar contract invoke` line, or null when the call cannot be written. */
	command: string | null;
	/** Why there is no command, or what the command cannot show. */
	reason?: string;
	note: string;
}

export const REPRODUCE_NOTE =
	'This command only simulates (--send=no): no transaction is sent. It runs against the current ledger, which may have changed since this run.';

const ACCESS_REASON =
	'Access-control vector: the command repeats the simulated call from the same account. It carries no authorization from any other account, so it cannot show who is allowed to call.';

/** Names come from the contract spec, which its author controls: only plain identifiers reach a command line. */
const NAME = /^\w+$/;

export interface Call {
	contractId: string;
	/** Public address the simulation used as its source. */
	source: string;
	functionName: string;
	vectorName: string;
	/** One entry per parameter, in order. */
	args: Array<{name: string; cli: CliArg}>;
}

/** Why the call cannot be written; empty when it can. */
function obstacles({functionName, args}: Call): string[] {
	// `contract invoke` does not offer constructors.
	if (functionName === '__constructor') return ['The CLI cannot invoke a constructor.'];
	if (!NAME.test(functionName)) return ['The function name is not a plain identifier.'];
	return args.flatMap(({name, cli}, i) => {
		if (!NAME.test(name)) return [`The name of argument ${i + 1} is not a plain identifier.`];
		// A reason may quote text of the contract: keep it on one visible line.
		return cli.ok ? [] : [`Argument "${name}" cannot be written for the CLI: ${cli.reason.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '?')}.`];
	});
}

export function buildReproduce(call: Call): Reproduce {
	const problems = obstacles(call);
	const command =
		problems.length > 0
			? null
			: [
					`stellar contract invoke --id ${call.contractId} --network testnet --send=no --source-account ${call.source} --`,
					call.functionName,
					...call.args.map(({name, cli}) => `--${name}=${(cli as {shell: string}).shell}`),
				].join(' ');
	const reasons = ACCESS_VECTORS.has(call.vectorName) ? [...problems, ACCESS_REASON] : problems;
	return {command, ...(reasons.length > 0 ? {reason: reasons.join(' ')} : {}), note: REPRODUCE_NOTE};
}
