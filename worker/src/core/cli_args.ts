import {Buffer} from 'node:buffer';
import {Address, scValToBigInt, xdr} from '@stellar/stellar-sdk';
import type {UdtRegistry, UdtStructDef, UdtUnionDef} from './udt_registry.js';

/**
 * An ScVal as the text `stellar contract invoke` (CLI 30.0.1) parses back into
 * the same ScVal. Pure: no network, no state, never throws.
 *
 * The CLI reads a bare argument and a value nested in JSON differently:
 *   - 128/256-bit integers: bare digits as an argument, a string inside JSON.
 *   - u64/i64: digits in both places; a string inside JSON is refused.
 *   - timepoint/duration: digits as an argument, {"timepoint":"n"} inside JSON.
 *   - an empty argument is refused, so text and bytes are always JSON strings.
 *   - a map key is read like a bare argument.
 *   - a plain Address is written without quotes, an Option<Address> with them.
 *
 * `shell` is the argument quoted for a POSIX shell. Pass it as `--name=value`:
 * the CLI takes a separate negative value only for some signed parameters.
 */
export type CliArg = {ok: true; raw: string; shell: string} | {ok: false; reason: string};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyTypeDef = any;

class NotExpressible extends Error {}

const refuse = (reason: string): never => {
	throw new NotExpressible(reason);
};

const MISMATCH = 'the value does not match the declared type';
const MAX_DEPTH = 32;

/** Integer types written as plain digits when they are a whole argument. */
const WIDE: Record<string, string> = {
	scSpecTypeU128: 'scvU128',
	scSpecTypeI128: 'scvI128',
	scSpecTypeU256: 'scvU256',
	scSpecTypeI256: 'scvI256',
	scSpecTypeTimepoint: 'scvTimepoint',
	scSpecTypeDuration: 'scvDuration',
};

export function toCliArg(value: xdr.ScVal, type: AnyTypeDef, registry: UdtRegistry = new Map()): CliArg {
	try {
		const raw = argument(value, type, registry, 0);
		return {ok: true, raw, shell: shellQuote(raw)};
	} catch (error) {
		// An accessor of the wrong XDR arm throws too: report it, never propagate.
		return {ok: false, reason: error instanceof NotExpressible ? error.message : MISMATCH};
	}
}

export function shellQuote(text: string): string {
	return /^[\w.,:/=-]+$/.test(text) ? text : `'${text.replaceAll("'", String.raw`'\''`)}'`;
}

/** JSON string with control, format and line-separator characters escaped: safe to show and paste. */
function jsonString(text: string): string {
	return JSON.stringify(text).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, found =>
		// One escape per UTF-16 unit, as JSON requires above U+FFFF.
		found.split('').map(unit => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`).join(''),
	);
}

function expect(value: xdr.ScVal, arm: string): xdr.ScVal {
	return value.switch().name === arm ? value : refuse(MISMATCH);
}

const integer = (value: xdr.ScVal, arm: string): string => scValToBigInt(expect(value, arm)).toString();

const items = (value: xdr.ScVal): xdr.ScVal[] => expect(value, 'scvVec').vec() ?? refuse(MISMATCH);

function utf8(bytes: Buffer | string): string {
	if (typeof bytes === 'string') return bytes;
	try {
		return new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(bytes);
	} catch {
		return refuse('the text is not valid UTF-8, which a command line cannot carry');
	}
}

function symbol(value: xdr.ScVal): string {
	const text = utf8(expect(value, 'scvSymbol').sym());
	// Any characters are accepted here; see checkMapSymbols for the one exception.
	if (Buffer.byteLength(text) > 32) refuse('symbol longer than 32 bytes');
	return text;
}

const isAddress = (type: AnyTypeDef): boolean => ['scSpecTypeAddress', 'scSpecTypeMuxedAddress'].includes(type.switch().name);

/**
 * The CLI validates everything it puts in a map (a struct is one), at any depth:
 * there a symbol may only hold a-z, A-Z, 0-9 and _. Elsewhere it does not check.
 */
function checkMapSymbols(value: xdr.ScVal, depth: number): void {
	if (depth > MAX_DEPTH) refuse('value nested too deeply');
	switch (value.switch().name) {
		case 'scvSymbol':
			if (!/^\w*$/.test(utf8(value.sym()))) refuse('symbol with other than a-z, A-Z, 0-9 and _ inside a map or struct');
			break;
		case 'scvVec':
			for (const item of value.vec() ?? []) checkMapSymbols(item, depth + 1);
			break;
		case 'scvMap':
			for (const entry of value.map() ?? []) {
				checkMapSymbols(entry.key(), depth + 1);
				checkMapSymbols(entry.val(), depth + 1);
			}

			break;
		default:
	}
}

/** A value as a whole command-line argument. */
function argument(value: xdr.ScVal, type: AnyTypeDef, registry: UdtRegistry, depth: number): string {
	const name = type.switch().name as string;
	if (name === 'scSpecTypeOption') {
		if (value.switch().name === 'scvVoid') return 'null';
		const some = type.option().valueType();
		// Inside an Option the CLI wants the address quoted, unlike a plain Address.
		return isAddress(some) ? json(value, some, registry, depth) : argument(value, some, registry, depth);
	}

	const arm = WIDE[name];
	if (arm) return integer(value, arm);
	const text = json(value, type, registry, depth);
	// A quoted address as a map key is looked up as an alias, quotes included.
	return isAddress(type) ? text.slice(1, -1) : text;
}

/** A value as JSON text, built by hand so 64-bit numbers keep every digit. */
function json(value: xdr.ScVal, type: AnyTypeDef, registry: UdtRegistry, depth: number): string {
	if (depth > MAX_DEPTH) refuse('value nested too deeply');
	const inner = (v: xdr.ScVal, t: AnyTypeDef) => json(v, t, registry, depth + 1);
	const list = (values: xdr.ScVal[], types: AnyTypeDef[]) =>
		values.length === types.length ? `[${values.map((v, i) => inner(v, types[i])).join(',')}]` : refuse(MISMATCH);
	const name = type.switch().name as string;

	switch (name) {
		case 'scSpecTypeBool':
			return String(expect(value, 'scvBool').b());
		case 'scSpecTypeU32':
			return String(expect(value, 'scvU32').u32());
		case 'scSpecTypeI32':
			return String(expect(value, 'scvI32').i32());
		case 'scSpecTypeU64':
			return integer(value, 'scvU64');
		case 'scSpecTypeI64':
			return integer(value, 'scvI64');
		case 'scSpecTypeU128':
		case 'scSpecTypeI128':
		case 'scSpecTypeU256':
		case 'scSpecTypeI256':
			return `"${integer(value, WIDE[name]!)}"`;
		case 'scSpecTypeTimepoint':
			return `{"timepoint":"${integer(value, 'scvTimepoint')}"}`;
		case 'scSpecTypeDuration':
			return `{"duration":"${integer(value, 'scvDuration')}"}`;
		case 'scSpecTypeSymbol':
			return jsonString(symbol(value));
		case 'scSpecTypeString':
			return jsonString(utf8(expect(value, 'scvString').str()));
		case 'scSpecTypeBytes':
			return `"${expect(value, 'scvBytes').bytes().toString('hex')}"`;
		case 'scSpecTypeBytesN': {
			const bytes = expect(value, 'scvBytes').bytes();
			// The CLI pads a short value, which would send something else.
			if (bytes.length !== type.bytesN().n()) refuse(`${bytes.length} bytes for a BytesN<${type.bytesN().n()}>`);
			return `"${bytes.toString('hex')}"`;
		}

		case 'scSpecTypeAddress':
		case 'scSpecTypeMuxedAddress': {
			const address = Address.fromScVal(expect(value, 'scvAddress')).toString();
			return /^[CGM]/.test(address) ? `"${address}"` : refuse('only account and contract addresses can be written');
		}

		case 'scSpecTypeVoid':
			expect(value, 'scvVoid');
			return '"void"';
		case 'scSpecTypeOption':
			return value.switch().name === 'scvVoid' ? 'null' : inner(value, type.option().valueType());
		case 'scSpecTypeVec': {
			const values = items(value);
			return list(values, values.map(() => type.vec().elementType()));
		}

		case 'scSpecTypeTuple':
			return list(items(value), type.tuple().valueTypes());
		case 'scSpecTypeMap': {
			const entries = expect(value, 'scvMap').map() ?? refuse(MISMATCH);
			checkMapSymbols(value, depth);
			const keys = entries.map(e => argument(e.key(), type.map().keyType(), registry, depth + 1));
			if (new Set(keys).size !== keys.length) refuse('map with a repeated key');
			return `{${entries.map((e, i) => `${jsonString(keys[i]!)}:${inner(e.val(), type.map().valueType())}`).join(',')}}`;
		}

		case 'scSpecTypeUdt': {
			const udtName = String(type.udt().name());
			const def = registry.get(udtName) ?? refuse(`type ${udtName} is not in the contract spec`);
			if (def.kind === 'struct') return struct(value, def, inner, list);
			if (def.kind === 'union') return union(value, def, inner, list);
			const number = expect(value, 'scvU32').u32();
			return def.cases.some(c => c.value === number) ? String(number) : refuse(`${number} is not a case of enum ${def.name}`);
		}

		default:
			return refuse(`type ${name.replace(/^scSpecType/, '')} is not supported`);
	}
}

type Inner = (value: xdr.ScVal, type: AnyTypeDef) => string;
type List = (values: xdr.ScVal[], types: AnyTypeDef[]) => string;

function struct(value: xdr.ScVal, def: UdtStructDef, inner: Inner, list: List): string {
	// Tuple struct (fields "0", "1", ...): on chain it is a vector.
	if (def.fields.some(f => f.name === '0')) {
		if (value.switch().name === 'scvMap') refuse(`tuple struct ${def.name} was sent as a map; the CLI sends it as a vector`);
		return list(items(value), def.fields.map(f => f.type));
	}

	const entries = expect(value, 'scvMap').map() ?? refuse(MISMATCH);
	if (entries.length !== def.fields.length) refuse(MISMATCH);
	checkMapSymbols(value, 0);
	const names = entries.map(e => symbol(e.key()));
	// The CLI always sorts the fields by their bytes.
	if (names.some((n, i) => i > 0 && Buffer.compare(Buffer.from(names[i - 1]!), Buffer.from(n)) >= 0)) {
		refuse(`fields of ${def.name} are not in the order the CLI sends them`);
	}

	const fields = entries.map((e, i) => {
		const field = def.fields.find(f => f.name === names[i]) ?? refuse(MISMATCH);
		return `${jsonString(field.name)}:${inner(e.val(), field.type)}`;
	});
	return `{${fields.join(',')}}`;
}

function union(value: xdr.ScVal, def: UdtUnionDef, inner: Inner, list: List): string {
	const [tag, ...payload] = items(value);
	const caseName = symbol(tag ?? refuse(MISMATCH));
	const found = def.cases.find(c => c.name === caseName) ?? refuse(`${caseName} is not a case of ${def.name}`);
	if (payload.length !== found.valueTypes.length) refuse(MISMATCH);
	if (payload.length === 0) return jsonString(caseName);
	if (payload.length > 1) return `{${jsonString(caseName)}:${list(payload, found.valueTypes)}}`;

	const only = inner(payload[0]!, found.valueTypes[0]);
	// The CLI reads an object with a "0" key in this position as a list of values.
	const parsed: unknown = JSON.parse(only);
	if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) && Object.hasOwn(parsed, '0')) {
		refuse(`the CLI cannot read a "0" key inside ${def.name}::${caseName}`);
	}

	return `{${jsonString(caseName)}:${only}}`;
}
