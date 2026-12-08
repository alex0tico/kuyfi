import { z } from "zod";
import { FAIL_ON_LEVELS } from "./core/gate.js";
import { containsSecretKey, SECRET_KEY_MESSAGE } from "./core/guards.js";
import { MAX_SEED } from "./core/seed.js";

/**
 * Input schemas kept apart from index.ts (which needs the Workers runtime) so
 * tests can register them on a real McpServer. Strict objects: an unknown or
 * misspelled key is rejected instead of being dropped silently.
 */

export const seedInput = z
	.number()
	.int()
	.min(0)
	.max(MAX_SEED)
	.optional()
	.describe(`Integer 0-${MAX_SEED} that drives every generated test datum. Same seed + same contract = same test data.`);

const knownValue = z.strictObject({
	type: z.enum(["address", "u32", "i32", "u64", "i64", "u128", "i128", "bool", "symbol", "string"]),
	value: z.union([z.string(), z.number(), z.boolean()]).describe("Integers may be given as strings (required beyond 2^53)."),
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

/**
 * The secret-key check runs before the object is validated: the schema's own
 * errors quote unknown key names, which could be the secret itself.
 */
export const setContextInput = z.preprocess(
	(input, ctx) => {
		if (!containsSecretKey(input)) return input;
		ctx.addIssue({ code: "custom", message: SECRET_KEY_MESSAGE });
		return z.NEVER;
	},
	z.strictObject({ context: contextInput, seed: seedInput }),
);

export const contractId = z.string().describe("Soroban contract address on Testnet (56 characters, starts with C).");
export const network = z.string().optional().describe('Only "testnet" is supported; any other value is rejected.');

export const fuzzContractInput = z.strictObject({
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
});

export const getReportInput = z.object({
	report_id: z.string().describe("The report_id returned by scan_contract or fuzz_contract."),
	format: z
		.enum(["json", "markdown"])
		.optional()
		.describe('"json" (default): the full report. "markdown": a readable summary of a fuzz report.'),
});

export const getStatusInput = z.strictObject({
	job_id: z.string().describe("The job_id returned by fuzz_contract with async=true."),
});

export const cancelJobInput = z.strictObject({
	job_id: z.string().describe("The job_id returned by fuzz_contract with async=true."),
});
