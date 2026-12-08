import { z } from "zod";
import { FAIL_ON_LEVELS } from "./core/gate.js";
import { containsSecretKey, SECRET_KEY_MESSAGE } from "./core/guards.js";
import { MAX_SEED } from "./core/seed.js";

/**
 * Input schemas kept apart from index.ts (which needs the Workers runtime) so
 * tests can register them on a real McpServer. Strict objects: an unknown or
 * misspelled key is rejected instead of being dropped silently.
 *
 * An error names the wrong field, from the schema, and what it accepts. It never
 * repeats what was sent. The SDK prints each issue as "path: message", and both
 * can hold names the caller typed, so they are rewritten here.
 */

/** Fields whose keys are chosen by the caller. */
const FREE_KEYS = new Set(["roles", "knownValues"]);

/** An entry under a free key is written as its position, from 1: context.knownValues[2].value. */
function quietPath(path: PropertyKey[], input: unknown): PropertyKey[] {
	const out: PropertyKey[] = [];
	let node = input;
	for (const segment of path) {
		const parent = String(out.at(-1));
		if (FREE_KEYS.has(parent) && typeof node === "object" && node !== null) {
			out[out.length - 1] = `${parent}[${Object.keys(node).indexOf(String(segment)) + 1}]`;
		} else {
			out.push(segment);
		}

		node = (node as Record<PropertyKey, unknown> | undefined)?.[segment];
	}

	return out;
}

function acceptedFields(shape: z.ZodRawShape, path: PropertyKey[]): string[] {
	if (path.length === 0) return Object.keys(shape);
	return path.length === 1 ? ["version", "roles", "knownValues"] : ["type", "value"];
}

/** The same schema, with errors that name the field and what it accepts, never the input. */
function quiet<S extends z.ZodObject>(schema: S, refuse?: (input: unknown) => string | null) {
	return z.preprocess((input, ctx) => {
		const refusal = refuse?.(input);
		if (refusal) {
			ctx.addIssue({ code: "custom", message: refusal });
			return z.NEVER;
		}

		const result = schema.safeParse(input);
		if (result.success) return input;
		for (const issue of result.error.issues) {
			const message =
				issue.code === "unrecognized_keys"
					? `${issue.keys.length} unrecognized field(s). Accepted: ${acceptedFields(schema.shape, issue.path).join(", ")}.`
					: issue.message;
			ctx.addIssue({ code: "custom", message, path: quietPath(issue.path, input) });
		}

		return z.NEVER;
	}, schema);
}

export const seedInput = z
	.number()
	.int()
	.min(0)
	.max(MAX_SEED)
	.optional()
	.describe(`Integer 0-${MAX_SEED} that drives every generated test datum. Same seed + same contract = same test data.`);

const knownValue = z.strictObject({
	type: z.enum(["address", "u32", "i32", "u64", "i64", "u128", "i128", "bool", "symbol", "string"]),
	value: z
		.union([z.string(), z.number(), z.boolean()], { error: "Invalid input: expected a string, a number or a boolean" })
		.describe("Integers may be given as strings (required beyond 2^53)."),
});

/** Same shape as the "context" block of the CLI's --config file, so it can be copied as is. */
export const contextInput = z
	.strictObject({
		version: z.literal(1),
		roles: z
			.record(z.string(), z.string())
			.optional()
			.describe("Role name -> Stellar address (G... or C...). Fills Address parameters with the same name (case-insensitive)."),
		knownValues: z
			.record(z.string(), knownValue)
			.optional()
			.describe("Parameter name -> typed value. Used only when the type matches the parameter's type."),
	})
	.describe('Campaign context, the same JSON as the "context" block of the Kuyfi CLI configuration.');

/** The secret-key check runs before the object is validated. */
export const setContextInput = quiet(z.strictObject({ context: contextInput, seed: seedInput }), (input) =>
	containsSecretKey(input) ? SECRET_KEY_MESSAGE : null,
);

export const contractId = z.string().describe("Soroban contract address on Testnet (56 characters, starts with C).");
export const network = z.string().optional().describe('Only "testnet" is supported; any other value is rejected.');

export const contractInput = z.object({ contract_id: contractId, network });

export const reportCardInput = z.object({ report_id: z.string().describe("The report_id returned by scan_contract or fuzz_contract.") });

export const fuzzContractInput = quiet(z.strictObject({
	contract_id: contractId,
	mode: z.string().optional().describe('Only "simulate" (default).'),
	max_vectors: z.number().int().optional().describe("Vectors to simulate, 1-50 (default 20)."),
	network,
	context_id: z.string().optional().describe("A context_id returned by set_context (yours, less than 24 hours old)."),
	seed: seedInput.describe(
		`Integer 0-${MAX_SEED} that drives every generated test datum. Overrides the seed fixed in the context. Absent: the context's seed, else a generated one; either way it is recorded in the report.`,
	),
	fail_on: z
		.enum(FAIL_ON_LEVELS)
		.optional()
		.describe("gate is FAIL when a counted finding has this severity or higher. Default medium."),
	include_hypotheses: z.boolean().optional().describe("true: hypotheses also count for gate. Default false: only supported findings."),
	include_inconclusive: z.boolean().optional().describe("true: inconclusive findings also count for gate. Default false."),
	async: z
		.boolean()
		.optional()
		.describe("true: queue the run and return a job_id at once (follow it with get_status). Default false: run now and return the report."),
}));

export const getReportInput = z.object({
	report_id: z.string().describe("The report_id returned by scan_contract or fuzz_contract."),
	format: z
		.enum(["json", "markdown"])
		.optional()
		.describe('"json" (default): the full report. "markdown": a readable summary of a fuzz report.'),
});

export const getStatusInput = quiet(z.strictObject({
	job_id: z.string().describe("The job_id returned by fuzz_contract with async=true."),
}));

export const cancelJobInput = quiet(z.strictObject({
	job_id: z.string().describe("The job_id returned by fuzz_contract with async=true."),
}));
