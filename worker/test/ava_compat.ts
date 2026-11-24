/**
 * Minimal ava-style `t` on top of vitest, so tests ported from the CLI
 * (source/**, ava) keep their bodies unchanged. Only the assertions those
 * tests use are provided.
 */
import {expect, test as vitestTest} from 'vitest';

type ErrorClass = abstract new (...args: never[]) => Error;

export interface Assertions {
	is(actual: unknown, expected: unknown, message?: string): void;
	not(actual: unknown, expected: unknown, message?: string): void;
	deepEqual(actual: unknown, expected: unknown, message?: string): void;
	notDeepEqual(actual: unknown, expected: unknown, message?: string): void;
	true(actual: unknown, message?: string): void;
	regex(actual: string, pattern: RegExp, message?: string): void;
	throws<E extends Error = Error>(fn: () => unknown, expectation?: {instanceOf?: ErrorClass}, message?: string): E | undefined;
}

const t: Assertions = {
	is: (actual, expected, message) => expect(actual, message).toBe(expected),
	not: (actual, expected, message) => expect(actual, message).not.toBe(expected),
	deepEqual: (actual, expected, message) => expect(actual, message).toEqual(expected),
	notDeepEqual: (actual, expected, message) => expect(actual, message).not.toEqual(expected),
	true: (actual, message) => expect(actual, message).toBe(true),
	regex: (actual, pattern, message) => expect(actual, message).toMatch(pattern),
	throws<E extends Error = Error>(fn: () => unknown, expectation?: {instanceOf?: ErrorClass}, message?: string) {
		let caught: unknown;
		try {
			fn();
		} catch (error) {
			caught = error;
		}

		expect(caught, message ?? 'expected the function to throw').toBeInstanceOf(expectation?.instanceOf ?? Error);
		return caught as E;
	},
};

export default function test(title: string, fn: (t: Assertions) => void | Promise<void>): void {
	vitestTest(title, () => fn(t));
}
