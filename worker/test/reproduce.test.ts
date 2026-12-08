import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {Keypair, nativeToScVal, rpc as SorobanRpc, StrKey, type Transaction, xdr} from '@stellar/stellar-sdk';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {toCliArg} from '../src/core/cli_args.js';
import {parseContextConfig} from '../src/core/context_config.js';
import {runFuzz} from '../src/core/fuzz_runner.js';
import {containsSecretKey} from '../src/core/guards.js';
import {buildReproduce, REPRODUCE_NOTE, type Call} from '../src/core/reproduce.js';
import {scanWasmBytes} from '../src/core/scanner.js';

const ID = StrKey.encodeContract(Buffer.alloc(32, 7));
const SOURCE = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 9)).publicKey();
const SECRET = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 7)).secret();
const PREFIX = `stellar contract invoke --id ${ID} --network testnet --send=no --source-account ${SOURCE} --`;
const T = xdr.ScSpecTypeDef;

const arg = (name: string, value: xdr.ScVal, type: xdr.ScSpecTypeDef) => ({name, cli: toCliArg(value, type)});
const call = (over: Partial<Call> = {}): Call => ({contractId: ID, source: SOURCE, functionName: 'run', vectorName: 'a::ZERO', args: [], ...over});

/** The arguments a real shell hands to `stellar` when the command is pasted. */
const argvOf = (command: string): string[] =>
	execFileSync('sh', ['-c', `stellar() { for a in "$@"; do printf '%s\\0' "$a"; done; }\n${command}`], {encoding: 'utf8', env: {HOME: '/expanded-home', PATH: process.env['PATH']}})
		.split('\0')
		.slice(0, -1);

describe('buildReproduce', () => {
	it('writes the whole command with simple arguments, negatives included', () => {
		const r = buildReproduce(
			call({args: [arg('amount', nativeToScVal(-5n, {type: 'i128'}), T.scSpecTypeI128()), arg('tick', xdr.ScVal.scvI32(-1), T.scSpecTypeI32())]}),
		);
		expect(r).toEqual({command: `${PREFIX} run --amount=-5 --tick=-1`, note: REPRODUCE_NOTE});
	});

	it('writes a function without parameters', () => {
		expect(buildReproduce(call()).command).toBe(`${PREFIX} run`);
	});

	it('quotes text so that the shell passes it unchanged and expands nothing', () => {
		const nasty = `it's "x" $HOME \${PATH} $(id) \`id\` ; rm -rf / \\ \nend`;
		const r = buildReproduce(call({args: [arg('memo', xdr.ScVal.scvString(nasty), T.scSpecTypeString()), arg('n', xdr.ScVal.scvU32(1), T.scSpecTypeU32())]}));
		expect(r.command).not.toContain('\n');
		const argv = argvOf(r.command!);
		expect(argv.slice(0, -2)).toEqual([...PREFIX.split(' ').slice(1), 'run']);
		expect(JSON.parse(argv.at(-2)!.slice('--memo='.length))).toBe(nasty);
		expect(argv.at(-1)).toBe('--n=1');
		expect(r.command).not.toContain('/expanded-home');
	});

	it('gives no command, and says which argument and why, when one cannot be written', () => {
		const r = buildReproduce(
			call({args: [arg('ok', xdr.ScVal.scvU32(1), T.scSpecTypeU32()), arg('label', xdr.ScVal.scvSymbol('a'.repeat(64)), T.scSpecTypeSymbol())]}),
		);
		expect(r).toEqual({command: null, reason: 'Argument "label" cannot be written for the CLI: symbol longer than 32 bytes.', note: REPRODUCE_NOTE});
	});

	it.each([
		['a function name', {functionName: 'run; rm -rf ~'}, /function name is not a plain identifier/],
		['a parameter name', {args: [arg('x=1 $(id)', xdr.ScVal.scvU32(1), T.scSpecTypeU32())]}, /name of argument 1 is not a plain identifier/],
		['a constructor', {functionName: '__constructor'}, /cannot invoke a constructor/],
	])('never puts %s of the contract spec on a command line unchecked', (_what, over, reason) => {
		const r = buildReproduce(call(over));
		expect(r.command).toBeNull();
		expect(r.reason).toMatch(reason);
		expect(r.reason).not.toMatch(/rm -rf|\$\(id\)/);
	});

	it('says what an access-control vector cannot show, keeping the same account', () => {
		const r = buildReproduce(call({vectorName: 'UNAUTHORIZED_ADDR_CALL'}));
		expect(r.command).toBe(`${PREFIX} run`);
		expect(r.reason).toMatch(/no authorization from any other account/);
	});
});

describe('findings[].reproduce in a run', () => {
	const fixture = (name: string) => scanWasmBytes(ID, new Uint8Array(readFileSync(new URL(`./fixtures/${name}.wasm`, import.meta.url))));
	const options = {maxVectors: 50, subrequestBudget: 1000, seed: 42};

	/** Every simulation fails with a storage error (an inconclusive finding) and is recorded. */
	function recordSimulations() {
		const calls: Array<{source: string; args: xdr.ScVal[]}> = [];
		vi.spyOn(SorobanRpc.Server.prototype, 'simulateTransaction').mockImplementation((async (tx: Transaction) => {
			const invoke = (tx.operations[0] as unknown as {func: {invokeContract(): {args(): xdr.ScVal[]}}}).func.invokeContract();
			calls.push({source: tx.source, args: invoke.args()});
			return {_parsed: true, id: '1', latestLedger: 1, error: 'HostError: Error(Storage, MissingValue)', events: []};
		}) as never);
		return calls;
	}

	afterEach(() => vi.restoreAllMocks());

	it.each(['broken_access_control', 'composite_udt_fixture'])('%s: every finding repeats the simulated call', async name => {
		const calls = recordSimulations();
		const report = await runFuzz(await fixture(name), options, 'kyf-20261124T000000Z-0123456789ab');
		expect(report.findings.length).toBeGreaterThan(0);

		for (const finding of report.findings) {
			const sent = calls[report.invocations.findIndex(i => i.functionName === finding.functionName && i.vectorName === finding.vectorName)]!;
			const {command, note} = finding.reproduce;
			expect(note).toBe(REPRODUCE_NOTE);
			expect(command).toContain(` --network testnet --send=no --source-account ${sent.source} -- ${finding.functionName}`);
			const argv = argvOf(command!);
			expect(argv.slice(argv.indexOf('--') + 2)).toEqual(finding.inputs.map(i => `--${i.param}=${i.value}`));
			expect(containsSecretKey(command)).toBe(false);
			expect(command).not.toMatch(/STELLAR_|--sign-with|--secret|--seed/);
		}

		if (name === 'composite_udt_fixture') {
			expect(report.findings.some(f => /--\w+='\{"/.test(f.reproduce.command!))).toBe(true);
		}
	});

	it('a secret key from an unchecked context never reaches a command', async () => {
		recordSimulations();
		const scanned = await fixture('broken_access_control');
		const memo = {...scanned, functions: [{name: 'memo', params: [{name: 'note', type: T.scSpecTypeString()}, {name: 'n', type: T.scSpecTypeU32()}], hasReturn: false, outputs: []}]};
		const context = parseContextConfig({version: 1, knownValues: {note: {type: 'string', value: SECRET}}});
		const report = await runFuzz(memo, {...options, context}, 'kyf-20261124T000000Z-0123456789ab');
		const hidden = report.findings.filter(f => f.inputs[0]!.configKey === 'knownValues.note');
		expect(hidden.length).toBeGreaterThan(0);
		for (const f of hidden) expect(f.reproduce).toMatchObject({command: null, reason: 'Argument "note" cannot be written for the CLI: it holds a secret key.'});
		expect(containsSecretKey(report)).toBe(false);
	});
});
