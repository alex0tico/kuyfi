import { z } from "zod";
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

export const setContextInput = z.strictObject({ context: contextInput, seed: seedInput });
