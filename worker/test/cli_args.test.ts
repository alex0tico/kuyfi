import {execFileSync} from 'node:child_process';
import {Address, Keypair, nativeToScVal, StrKey, xdr} from '@stellar/stellar-sdk';
import {describe, expect, it} from 'vitest';
import {shellQuote, toCliArg} from '../src/core/cli_args.js';
import {baseline} from '../src/core/type_gen.js';
import type {UdtRegistry} from '../src/core/udt_registry.js';

// The expected texts marked as verified in the commit were accepted by stellar CLI 30.0.1
// and rebuilt the same ScVal; these tests pin them without network or CLI.

const T = xdr.ScSpecTypeDef;
const V = xdr.ScVal;
const t = {
	bool: T.scSpecTypeBool(),
	u32: T.scSpecTypeU32(),
	i32: T.scSpecTypeI32(),
	u64: T.scSpecTypeU64(),
	i64: T.scSpecTypeI64(),
	u128: T.scSpecTypeU128(),
	i128: T.scSpecTypeI128(),
	u256: T.scSpecTypeU256(),
	i256: T.scSpecTypeI256(),
	timepoint: T.scSpecTypeTimepoint(),
	duration: T.scSpecTypeDuration(),
	symbol: T.scSpecTypeSymbol(),
	string: T.scSpecTypeString(),
	bytes: T.scSpecTypeBytes(),
	address: T.scSpecTypeAddress(),
	void: T.scSpecTypeVoid(),
	val: T.scSpecTypeVal(),
	bytesN: (n: number) => T.scSpecTypeBytesN(new xdr.ScSpecTypeBytesN({n})),
	option: (valueType: xdr.ScSpecTypeDef) => T.scSpecTypeOption(new xdr.ScSpecTypeOption({valueType})),
	vec: (elementType: xdr.ScSpecTypeDef) => T.scSpecTypeVec(new xdr.ScSpecTypeVec({elementType})),
	map: (keyType: xdr.ScSpecTypeDef, valueType: xdr.ScSpecTypeDef) => T.scSpecTypeMap(new xdr.ScSpecTypeMap({keyType, valueType})),
	tuple: (...valueTypes: xdr.ScSpecTypeDef[]) => T.scSpecTypeTuple(new xdr.ScSpecTypeTuple({valueTypes})),
	udt: (name: string) => T.scSpecTypeUdt(new xdr.ScSpecTypeUdt({name})),
};

const int = (type: string, n: bigint) => nativeToScVal(n, {type});
const sym = (s: string) => V.scvSymbol(s);
const str = (s: string | Buffer) => V.scvString(s);
const vec = (...items: xdr.ScVal[]) => V.scvVec(items);
const entry = (key: xdr.ScVal, val: xdr.ScVal) => new xdr.ScMapEntry({key, val});
const map = (...entries: xdr.ScMapEntry[]) => V.scvMap(entries);
const bytes = (hex: string) => V.scvBytes(Buffer.from(hex, 'hex'));
const G = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 9)).publicKey();
const C = StrKey.encodeContract(Buffer.alloc(32, 5));
const addr = (a: string) => new Address(a).toScVal();
const p = (n: bigint) => 2n ** n;
const point = (x: bigint, y: bigint) => map(entry(sym('x'), int('i128', x)), entry(sym('y'), int('i128', y)));

const registry: UdtRegistry = new Map([
	['Point', {kind: 'struct', name: 'Point', fields: [{name: 'x', type: t.i128}, {name: 'y', type: t.i128}]}],
	['Wrapper', {kind: 'struct', name: 'Wrapper', fields: [{name: 'anchor', type: t.udt('Point')}, {name: 'status', type: t.udt('Status')}]}],
	['Expiry', {kind: 'struct', name: 'Expiry', fields: [{name: '0', type: t.option(t.u64)}]}],
	['Status', {kind: 'enum', name: 'Status', cases: [{name: 'Active', value: 1}, {name: 'Closed', value: 3}]}],
	[
		'Action',
		{
			kind: 'union',
			name: 'Action',
			cases: [
				{name: 'Noop', valueTypes: []},
				{name: 'Set', valueTypes: [t.u32]},
				{name: 'Move', valueTypes: [t.udt('Point'), t.udt('Point')]},
				{name: 'Table', valueTypes: [t.map(t.u32, t.u32)]},
			],
		},
	],
]);

const raw = (value: xdr.ScVal, type: xdr.ScSpecTypeDef) => {
	const result = toCliArg(value, type, registry);
	if (!result.ok) throw new Error(result.reason);
	return result.raw;
};
const reason = (value: xdr.ScVal, type: xdr.ScSpecTypeDef) => {
	const result = toCliArg(value, type, registry);
	if (result.ok) throw new Error(`expected a refusal, got ${result.raw}`);
	return result.reason;
};

describe('toCliArg: scalars', () => {
	it.each<[string, xdr.ScVal, xdr.ScSpecTypeDef, string]>([
		['bool true', V.scvBool(true), t.bool, 'true'],
		['bool false', V.scvBool(false), t.bool, 'false'],
		['u32 zero', V.scvU32(0), t.u32, '0'],
		['u32 max', V.scvU32(4294967295), t.u32, '4294967295'],
		['i32 negative', V.scvI32(-1), t.i32, '-1'],
		['i32 min', V.scvI32(-2147483648), t.i32, '-2147483648'],
		['i32 max', V.scvI32(2147483647), t.i32, '2147483647'],
		['u64 beyond 2^53', int('u64', p(53n) + 1n), t.u64, '9007199254740993'],
		['u64 max', int('u64', p(64n) - 1n), t.u64, '18446744073709551615'],
		['i64 min', int('i64', -p(63n)), t.i64, '-9223372036854775808'],
		['i64 max', int('i64', p(63n) - 1n), t.i64, '9223372036854775807'],
		['u128 max', int('u128', p(128n) - 1n), t.u128, '340282366920938463463374607431768211455'],
		['i128 zero', int('i128', 0n), t.i128, '0'],
		['i128 min', int('i128', -p(127n)), t.i128, '-170141183460469231731687303715884105728'],
		['i128 max', int('i128', p(127n) - 1n), t.i128, '170141183460469231731687303715884105727'],
		['u256 max', int('u256', p(256n) - 1n), t.u256, String(p(256n) - 1n)],
		['i256 min', int('i256', -p(255n)), t.i256, String(-p(255n))],
		['i256 max', int('i256', p(255n) - 1n), t.i256, String(p(255n) - 1n)],
		['timepoint', V.scvTimepoint(xdr.Uint64.fromString('0')), t.timepoint, '0'],
		['duration', V.scvDuration(xdr.Uint64.fromString('18446744073709551615')), t.duration, '18446744073709551615'],
		['symbol', sym('A_9'), t.symbol, '"A_9"'],
		['empty symbol', sym(''), t.symbol, '""'],
		['32-byte symbol', sym('a'.repeat(32)), t.symbol, `"${'a'.repeat(32)}"`],
		['string', str('two words'), t.string, '"two words"'],
		['empty string', str(''), t.string, '""'],
		['bytes', bytes('00ff10'), t.bytes, '"00ff10"'],
		['empty bytes', bytes(''), t.bytes, '""'],
		['BytesN', bytes('abcd'), t.bytesN(2), '"abcd"'],
		['account address', addr(G), t.address, G],
		['contract address', addr(C), t.address, C],
		['void', V.scvVoid(), t.void, '"void"'],
	])('%s', (_name, value, type, expected) => {
		expect(raw(value, type)).toBe(expected);
	});
});

describe('toCliArg: composites', () => {
	it('writes None as null and Some as the inner argument', () => {
		expect(raw(V.scvVoid(), t.option(t.i128))).toBe('null');
		expect(raw(int('i128', -5n), t.option(t.i128))).toBe('-5');
		expect(raw(addr(G), t.option(t.address))).toBe(`"${G}"`);
		expect(raw(str('null'), t.option(t.string))).toBe('"null"');
	});

	it('writes vectors and tuples as arrays, with wide integers quoted and 64-bit ones bare', () => {
		expect(raw(vec(), t.vec(t.u32))).toBe('[]');
		expect(raw(vec(int('i128', -1n)), t.vec(t.i128))).toBe('["-1"]');
		expect(raw(vec(int('u256', 7n)), t.vec(t.u256))).toBe('["7"]');
		expect(raw(vec(int('u64', p(64n) - 1n)), t.vec(t.u64))).toBe('[18446744073709551615]');
		expect(raw(vec(addr(G), V.scvU32(7), V.scvVoid()), t.tuple(t.address, t.u32, t.option(t.u32)))).toBe(`["${G}",7,null]`);
		expect(raw(vec(V.scvTimepoint(xdr.Uint64.fromString('5'))), t.vec(t.timepoint))).toBe('[{"timepoint":"5"}]');
	});

	it('writes map keys the way the CLI reads a bare argument', () => {
		expect(raw(map(), t.map(t.symbol, t.u32))).toBe('{}');
		expect(raw(map(entry(sym('123'), V.scvU32(1))), t.map(t.symbol, t.u32))).toBe(String.raw`{"\"123\"":1}`);
		expect(raw(map(entry(addr(C), V.scvU32(1))), t.map(t.address, t.u32))).toBe(`{"${C}":1}`);
		expect(raw(map(entry(int('i128', -2n), V.scvBool(true))), t.map(t.i128, t.bool))).toBe('{"-2":true}');
		expect(raw(map(entry(vec(sym('Noop')), V.scvU32(1))), t.map(t.udt('Action'), t.u32))).toBe(String.raw`{"\"Noop\"":1}`);
	});

	it('writes structs, nested structs, tuple structs, enums and unions', () => {
		expect(raw(point(1n, -2n), t.udt('Point'))).toBe('{"x":"1","y":"-2"}');
		expect(raw(map(entry(sym('anchor'), point(5n, 6n)), entry(sym('status'), V.scvU32(3))), t.udt('Wrapper'))).toBe(
			'{"anchor":{"x":"5","y":"6"},"status":3}',
		);
		expect(raw(vec(V.scvVoid()), t.udt('Expiry'))).toBe('[null]');
		expect(raw(V.scvU32(1), t.udt('Status'))).toBe('1');
		expect(raw(vec(sym('Noop')), t.udt('Action'))).toBe('"Noop"');
		expect(raw(vec(sym('Set'), V.scvU32(9)), t.udt('Action'))).toBe('{"Set":9}');
		expect(raw(vec(sym('Move'), point(1n, 2n), point(3n, 4n)), t.udt('Action'))).toBe(
			'{"Move":[{"x":"1","y":"2"},{"x":"3","y":"4"}]}',
		);
	});
});

describe('toCliArg: quoting', () => {
	const nasty = [`it's "quoted"`, 'line1\nline2\r\ttab', '"abc"', '$(id) `id` ; & | > x', '--help', 'a\\b', 'ñ 中 🐈', '\u0000\u001b[31m‮ ', "'''"];

	it.each(nasty.map(s => [JSON.stringify(s), s]))('survives a shell and JSON: %s', (_label, text) => {
		const result = toCliArg(str(text), t.string);
		if (!result.ok) throw new Error(result.reason);
		expect(JSON.parse(result.raw)).toBe(text);
		expect(result.raw).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
		expect(execFileSync('sh', ['-c', `printf %s ${result.shell}`], {encoding: 'utf8'})).toBe(result.raw);
	});

	it('quotes only when needed', () => {
		expect(shellQuote('-5')).toBe('-5');
		expect(shellQuote(G)).toBe(G);
		expect(shellQuote('')).toBe("''");
		expect(shellQuote("a'b")).toBe(String.raw`'a'\''b'`);
	});
});

describe('toCliArg: symbols the CLI takes although a contract would not declare them', () => {
	it.each(['a b-c', `it's "x"`, 'a\nb', 'ñandú', '$(id)', '--help', '\u0000'].map(s => [JSON.stringify(s), s]))('%s', (_label, text) => {
		expect(JSON.parse(raw(sym(text), t.symbol))).toBe(text);
	});

	it('takes them in a vector and as a union payload', () => {
		expect(raw(vec(sym('a b')), t.vec(t.symbol))).toBe('["a b"]');
		const tagged: UdtRegistry = new Map([['Asset', {kind: 'union', name: 'Asset', cases: [{name: 'Other', valueTypes: [t.symbol]}]}]]);
		expect(toCliArg(vec(sym('Other'), sym('a-b')), t.udt('Asset'), tagged)).toMatchObject({ok: true, raw: '{"Other":"a-b"}'});
	});

	// stellar-xdr validates the contents of every map it builds.
	it.each<[string, xdr.ScVal, xdr.ScSpecTypeDef]>([
		['a map key', map(entry(sym('a b'), V.scvU32(1))), t.map(t.symbol, t.u32)],
		['a map value', map(entry(V.scvU32(1), sym('a-b'))), t.map(t.u32, t.symbol)],
		['a vector inside a map', map(entry(V.scvU32(1), vec(sym('ñ')))), t.map(t.u32, t.vec(t.symbol))],
		['a vector of maps', vec(map(entry(sym('a b'), V.scvU32(1)))), t.vec(t.map(t.symbol, t.u32))],
		['a struct field', map(entry(sym('tag'), sym('a b'))), t.udt('Tagged')],
	])('refuses them in %s', (_where, value, type) => {
		const tagged: UdtRegistry = new Map([['Tagged', {kind: 'struct', name: 'Tagged', fields: [{name: 'tag', type: t.symbol}]}]]);
		expect(toCliArg(value, type, tagged)).toMatchObject({ok: false, reason: expect.stringMatching(/inside a map or struct/)});
	});
});

describe('toCliArg: not expressible, never an exception', () => {
	it.each<[string, xdr.ScVal, xdr.ScSpecTypeDef, RegExp]>([
		['a symbol over 32 bytes', sym('a'.repeat(64)), t.symbol, /longer than 32/],
		['a symbol of 33 bytes in 17 characters', sym(`a${'ñ'.repeat(16)}`), t.symbol, /longer than 32/],
		['a symbol that is not UTF-8', V.scvSymbol(Buffer.from([0xff])), t.symbol, /not valid UTF-8/],
		['text that is not UTF-8', str(Buffer.from([0xff, 0xfe])), t.string, /not valid UTF-8/],
		['a BytesN of another length', bytes('ab'), t.bytesN(32), /1 bytes for a BytesN<32>/],
		['a value of another type', V.scvU32(1), t.i128, /does not match/],
		['an unknown user type', V.scvU32(1), t.udt('Missing'), /not in the contract spec/],
		['an undeclared enum value', V.scvU32(2), t.udt('Status'), /not a case of enum/],
		['an unknown union case', vec(sym('Nope')), t.udt('Action'), /not a case of Action/],
		['a union case with the wrong payload', vec(sym('Set')), t.udt('Action'), /does not match/],
		['a map under a union case with a "0" key', vec(sym('Table'), map(entry(V.scvU32(0), V.scvU32(1)))), t.udt('Action'), /"0" key/],
		['a repeated map key', map(entry(sym('a'), V.scvU32(1)), entry(sym('a'), V.scvU32(2))), t.map(t.symbol, t.u32), /repeated key/],
		['struct fields out of order', map(entry(sym('y'), int('i128', 1n)), entry(sym('x'), int('i128', 1n))), t.udt('Point'), /not in the order/],
		['a bad value deep inside', vec(vec(sym('a'.repeat(33)))), t.vec(t.vec(t.symbol)), /longer than 32/],
		['a type with no CLI form', V.scvU32(1), t.val, /not supported/],
	])('%s', (_name, value, type, expected) => {
		expect(reason(value, type)).toMatch(expected);
	});

	it('writes the vector the generator builds for a tuple struct, and refuses a map', () => {
		const sent = baseline(t.udt('Expiry'), registry)!;
		expect(sent.switch().name).toBe('scvVec');
		expect(toCliArg(sent, t.udt('Expiry'), registry).ok).toBe(true);
		const asMap = V.scvMap([new xdr.ScMapEntry({key: V.scvSymbol('0'), val: V.scvU32(0)})]);
		expect(reason(asMap, t.udt('Expiry'))).toMatch(/sent as a map/);
	});
});
