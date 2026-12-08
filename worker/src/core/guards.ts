import {StrKey} from '@stellar/stellar-sdk';
import {TESTNET_RPC_URL} from './network.js';
import {MAX_SEED} from './seed.js';

export class ToolError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'ToolError';
	}
}

/** C + 55 base32 chars (the CLI's shape rule) plus the StrKey checksum. */
export function parseContractId(value: string): string {
	const id = value.trim();
	if (!/^C[A-Z2-7]{55}$/.test(id) || !StrKey.isValidContract(id)) {
		throw new ToolError(
			'Invalid contract_id: expected a 56-character Soroban contract address starting with "C" (for example C...).',
		);
	}

	return id;
}

/** Testnet is the only network. Anything else is refused with a clear message. */
export function assertTestnet(network: string | undefined): void {
	if (network !== undefined && network.toLowerCase() !== 'testnet') {
		throw new ToolError(
			'Invalid network: the only accepted value is "testnet" (or leave it out). Kuyfi MCP works on Stellar Testnet only; there is no mainnet support.',
		);
	}
}

export function parseMode(mode: string | undefined): 'simulate' {
	if (mode !== undefined && mode !== 'simulate') {
		throw new ToolError(
			'Invalid mode: the only accepted value is "simulate" (or leave it out). This server never signs or sends transactions.',
		);
	}

	return 'simulate';
}

export const HARD_MAX_VECTORS = 50;
export const DEFAULT_MAX_VECTORS = 20;

export function parseMaxVectors(value: number | undefined): number {
	const n = value ?? DEFAULT_MAX_VECTORS;
	if (!Number.isInteger(n) || n < 1 || n > HARD_MAX_VECTORS) {
		throw new ToolError(
			`max_vectors must be an integer between 1 and ${HARD_MAX_VECTORS} (hard limit).`,
		);
	}

	return n;
}

/** Fixed Testnet RPC; the URL is never taken from user input. */
export function testnetRpcUrl(): string {
	return TESTNET_RPC_URL;
}

/** Fixed text: it must never quote the input, not even a fragment or the field that held it. */
export const SECRET_KEY_MESSAGE =
	'The input contains a Stellar secret key (S...). Remove it: Kuyfi never needs one. Use public addresses (G... or C...). Nothing was saved. Treat that key as exposed.';

/** Every position is tried, so a key glued to other text is still found. The checksum rules out look-alikes. */
const SECRET_CANDIDATE = /(?=(S[A-Z2-7]{55}))/g;

/** True if any string or property name, at any depth, holds a Stellar secret key. */
export function containsSecretKey(input: unknown): boolean {
	// A stack, not recursion: the input is untrusted and may be nested very deeply.
	const pending: unknown[] = [input];
	while (pending.length > 0) {
		const value = pending.pop();
		if (typeof value === 'string') {
			for (const match of value.matchAll(SECRET_CANDIDATE)) {
				if (StrKey.isValidEd25519SecretSeed(match[1]!)) return true;
			}
		} else if (typeof value === 'object' && value !== null) {
			for (const [key, child] of Object.entries(value)) pending.push(key, child);
		}
	}

	return false;
}

/** Same range as the CLI's --seed: an integer from 0 to 2^32-1, never coerced. */
export function parseSeed(value: number | undefined): number | undefined {
	if (value === undefined) return undefined;
	if (!Number.isInteger(value) || value < 0 || value > MAX_SEED) {
		throw new ToolError(`seed must be an integer from 0 to ${MAX_SEED}.`);
	}

	return value;
}
