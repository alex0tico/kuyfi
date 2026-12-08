import {readFileSync} from 'node:fs';
import {Address, Keypair, rpc as SorobanRpc, StrKey, type Transaction, xdr} from '@stellar/stellar-sdk';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {toCliArg} from '../src/core/cli_args.js';
import {parseContextConfig} from '../src/core/context_config.js';
import {runFuzz} from '../src/core/fuzz_runner.js';
import {isValidProvenance} from '../src/core/provenance.js';
import {scanWasmBytes} from '../src/core/scanner.js';
import {SeedError} from '../src/core/seed.js';

// Valid checksum, generated from constant bytes; it points at nothing real.
const FAKE_ID = StrKey.encodeContract(Buffer.alloc(32, 7));
const wasm = new Uint8Array(readFileSync(new URL('./fixtures/broken_access_control.wasm', import.meta.url)));
// Functions: get_value(), set_admin_value(admin: Address, value: i128), secure_set_admin_value(admin, value).
const scan = () => scanWasmBytes(FAKE_ID, wasm);
const REPORT_ID = 'kyf-20261124T000000Z-0123456789ab';
const NOW = new Date('2026-11-24T00:00:00Z');

/** Every simulation is answered with a storage error (an inconclusive finding) and recorded. */
function recordSimulations() {
	const calls: Array<{source: string; fn: string; args: string[]}> = [];
	vi.spyOn(SorobanRpc.Server.prototype, 'simulateTransaction').mockImplementation((async (tx: Transaction) => {
		const invoke = (tx.operations[0] as unknown as {func: {invokeContract(): {functionName(): Buffer; args(): Array<{toXDR(f: 'base64'): string}>}}}).func.invokeContract();
		calls.push({source: tx.source, fn: invoke.functionName().toString(), args: invoke.args().map(a => a.toXDR('base64'))});
		return {_parsed: true, id: '1', latestLedger: 1, error: 'HostError: Error(Storage, MissingValue)', events: []};
	}) as never);
	return calls;
}

const options = {maxVectors: 50, subrequestBudget: 1000};

afterEach(() => vi.restoreAllMocks());

describe('runFuzz seed', () => {
	it('the same seed repeats the same source key, arguments and findings; the seed is recorded', async () => {
		const run = async (seed: number) => {
			const calls = recordSimulations();
			const report = await runFuzz(await scan(), {...options, seed}, REPORT_ID, NOW);
			vi.restoreAllMocks();
			return {calls, report};
		};

		const a = await run(42);
		const b = await run(42);
		expect(a.calls.length).toBeGreaterThan(0);
		expect(a.calls).toEqual(b.calls);
		expect(a.report).toEqual(b.report);
		expect(a.report.seed).toEqual({value: 42, generated: false});
		expect(a.report.findings.length).toBeGreaterThan(0);
	});

	it('a different seed changes the generated test data', async () => {
		const first = recordSimulations();
		await runFuzz(await scan(), {...options, seed: 1}, REPORT_ID, NOW);
		vi.restoreAllMocks();
		const second = recordSimulations();
		await runFuzz(await scan(), {...options, seed: 2}, REPORT_ID, NOW);
		expect(first[0]!.source).not.toBe(second[0]!.source);
		expect(first.map(c => c.args)).not.toEqual(second.map(c => c.args));
	});

	it('without a seed one is generated and recorded, and replaying it repeats the run', async () => {
		const first = recordSimulations();
		const report = await runFuzz(await scan(), options, REPORT_ID, NOW);
		vi.restoreAllMocks();
		expect(report.seed.generated).toBe(true);
		expect(Number.isInteger(report.seed.value)).toBe(true);

		const replay = recordSimulations();
		await runFuzz(await scan(), {...options, seed: report.seed.value}, REPORT_ID, NOW);
		expect(replay).toEqual(first);
	});

	it('an invalid seed is refused, never coerced', async () => {
		recordSimulations();
		for (const seed of [-1, 1.5, 2 ** 32, Number.NaN]) {
			await expect(runFuzz(await scan(), {...options, seed}, REPORT_ID, NOW)).rejects.toBeInstanceOf(SeedError);
		}
	});
});

describe('runFuzz provenance', () => {
	it('every finding carries one valid provenance entry per parameter, and the audit is 100%', async () => {
		recordSimulations();
		const s = await scan();
		const report = await runFuzz(s, {...options, seed: 7}, REPORT_ID, NOW);
		const paramCount = new Map(s.functions.map(f => [f.name, f.params.length]));
		for (const f of report.findings) {
			expect(f.inputs).toHaveLength(paramCount.get(f.functionName)!);
			expect(f.inputs.every(i => isValidProvenance(i))).toBe(true);
			expect(f.inputs.every(i => i.seeded || i.source !== 'test_data' || i.rule.startsWith('self_call'))).toBe(true);
		}

		expect(report.provenance.percent).toBe(100);
		expect(report.provenance.missing).toEqual([]);
		expect(report.provenance.vectorsExecuted).toBe(report.execution.vectorsExecuted);
	});

	it('each parameter appears exactly once in a finding\'s inputs, in parameter order (with and without context)', async () => {
		const ADMIN = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 9)).publicKey();
		const context = parseContextConfig({version: 1, roles: {admin: ADMIN}, knownValues: {value: {type: 'i128', value: '1000'}}});
		for (const extra of [{}, {context}]) {
			recordSimulations(); // storage error on every simulation: every executed vector becomes a finding
			const s = await scan();
			const report = await runFuzz(s, {...options, seed: 7, ...extra}, REPORT_ID, NOW);
			vi.restoreAllMocks();
			const paramNames = new Map(s.functions.map(f => [f.name, f.params.map(p => p.name)]));
			expect(report.findings.length).toBe(report.execution.vectorsExecuted);
			for (const f of report.findings) {
				const names = f.inputs.map(i => i.param);
				expect(new Set(names).size, `${f.functionName}::${f.vectorName} repeats a parameter: ${names.join(', ')}`).toBe(names.length);
				expect(names, `${f.functionName}::${f.vectorName}`).toEqual(paramNames.get(f.functionName));
			}
		}
	});

	it('vectors refused by the simulation limit stay in the provenance population', async () => {
		recordSimulations();
		const report = await runFuzz(await scan(), {maxVectors: 3, subrequestBudget: 1000, seed: 7}, REPORT_ID, NOW);
		expect(report.provenance.vectorsExecuted).toBe(3);
		expect(report.provenance.vectorsRefusedByBudget).toBe(report.execution.vectorsNotRun);
		expect(report.provenance.vectorsRefusedByBudget).toBeGreaterThan(0);
		expect(report.provenance.percent).toBe(100);
	});
});

describe('runFuzz invocations', () => {
	/** Cycles accepted / rejected / tool failure, so findings and non-findings both occur. */
	function mixedSimulations() {
		const calls: string[] = [];
		vi.spyOn(SorobanRpc.Server.prototype, 'simulateTransaction').mockImplementation((async (tx: Transaction) => {
			const invoke = (tx.operations[0] as unknown as {func: {invokeContract(): {functionName(): Buffer}}}).func.invokeContract();
			calls.push(invoke.functionName().toString());
			const base = {_parsed: true, id: '1', latestLedger: 1, events: []};
			if (calls.length % 3 === 0) throw new Error('network down');
			return calls.length % 3 === 1 ? {...base, result: {auth: [], retval: undefined}} : {...base, error: 'HostError: Error(Storage, MissingValue)'};
		}) as never);
		return calls;
	}

	it('every executed vector appears exactly once, with its function, vector, inputs and signal', async () => {
		for (const maxVectors of [50, 3]) {
			const calls = mixedSimulations();
			const s = await scan();
			const report = await runFuzz(s, {maxVectors, subrequestBudget: 1000, seed: 7}, REPORT_ID, NOW);
			vi.restoreAllMocks();
			const {invocations, summary, findings} = report;

			// One entry per simulation sent, in the same order; vectors not run are not listed.
			expect(invocations.map(i => i.functionName)).toEqual(calls);
			expect(invocations).toHaveLength(report.execution.vectorsExecuted);
			const key = (v: {functionName: string; vectorName: string}) => `${v.functionName}::${v.vectorName}`;
			expect(new Set(invocations.map(key)).size).toBe(invocations.length);

			const paramNames = new Map(s.functions.map(f => [f.name, f.params.map(p => p.name)]));
			for (const i of invocations) {
				expect(i.inputs.map(x => x.param), key(i)).toEqual(paramNames.get(i.functionName));
				expect(i.signal, key(i)).toBeTruthy();
			}

			// The list agrees with the findings and the counts the report already had.
			for (const f of findings) expect(invocations.find(i => key(i) === key(f))).toMatchObject({signal: f.signal, inputs: f.inputs});
			const count = (...signals: string[]) => invocations.filter(i => signals.includes(i.signal)).length;
			expect(count('SECURE', 'PRECONDITION_FAIL')).toBe(summary.noFinding);
			expect(count('NOT_EVALUATED')).toBe(summary.notEvaluated);
			expect(count('OPERATIONAL_ERROR')).toBe(summary.operationalErrors);
			expect(summary.totalFindings + summary.noFinding + summary.notEvaluated + summary.operationalErrors).toBe(invocations.length);
			expect(count('OPERATIONAL_ERROR')).toBeGreaterThan(0);
			if (maxVectors === 50) expect(summary.noFinding + summary.notEvaluated).toBeGreaterThan(0);
			else expect(report.execution.vectorsNotRun).toBeGreaterThan(0);
		}
	});
});

describe('runFuzz context', () => {
	const ADMIN = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 9)).publicKey();
	const context = parseContextConfig({
		version: 1,
		roles: {admin: ADMIN},
		knownValues: {value: {type: 'i128', value: '1000'}, typo: {type: 'u32', value: 1}},
	});

	it('a matching role replaces the generated Address and is reported as configured_context per finding', async () => {
		const calls = recordSimulations();
		const report = await runFuzz(await scan(), {...options, seed: 7, context}, REPORT_ID, NOW);
		const adminArg = new Address(ADMIN).toScVal().toXDR('base64');
		// The baseline call (every argument neutral) uses the configured admin.
		expect(calls.some(c => c.fn === 'set_admin_value' && c.args[0] === adminArg)).toBe(true);

		const withAdmin = report.findings.filter(f => f.inputs.some(i => i.configKey === 'roles.admin'));
		expect(withAdmin.length).toBeGreaterThan(0);
		for (const f of withAdmin) {
			const admin = f.inputs.find(i => i.param === 'admin')!;
			expect(admin).toMatchObject({source: 'configured_context', rule: 'baseline:context', configKey: 'roles.admin'});
		}

		expect(report.context).toEqual({keysUsed: ['knownValues.value', 'roles.admin'], keysUnused: ['knownValues.typo']});
		expect(report.provenance.percent).toBe(100);
	});

	it('without a context the report has no context block (unchanged shape)', async () => {
		recordSimulations();
		const report = await runFuzz(await scan(), {...options, seed: 7}, REPORT_ID, NOW);
		expect('context' in report).toBe(false);
		expect(report.findings.every(f => f.inputs.every(i => i.source !== 'configured_context'))).toBe(true);
	});
});

describe('runFuzz provenance definition', () => {
	it('describes a simulation-only run (no broadcast or campaign wording)', async () => {
		recordSimulations();
		const report = await runFuzz(await scan(), {...options, seed: 7}, REPORT_ID, NOW);
		expect(report.provenance.definition).toMatch(/simulat/);
		expect(report.provenance.definition).not.toMatch(/broadcast|campaign/i);
	});
});

describe('runFuzz sent values', () => {
	it('every input of every invocation and finding carries the value that was simulated', async () => {
		const calls = recordSimulations();
		const scanned = await scan();
		const report = await runFuzz(scanned, {...options, seed: 42}, REPORT_ID, NOW);

		expect(report.invocations.length).toBe(calls.length);
		report.invocations.forEach((invocation, n) => {
			const params = scanned.functions.find(f => f.name === invocation.functionName)!.params;
			const sent = calls[n]!.args.map((a, i) => toCliArg(xdr.ScVal.fromXDR(a, 'base64'), params[i]!.type, scanned.udtRegistry));
			expect(invocation.inputs.map(i => i.value)).toEqual(sent.map(a => (a.ok ? a.raw : undefined)));
			expect(invocation.inputs.every(i => typeof i.value === 'string')).toBe(true);
		});
		expect(report.findings.length).toBeGreaterThan(0);
		for (const f of report.findings) {
			expect(f.inputs).toEqual(report.invocations.find(i => i.functionName === f.functionName && i.vectorName === f.vectorName)!.inputs);
		}

		// `value` is the one new field of an input: parity.mjs compares all the others.
		const fields = new Set(report.invocations.flatMap(i => i.inputs.flatMap(input => Object.keys(input))));
		expect([...fields].filter(k => !['param', 'rule', 'source', 'configKey', 'seeded', 'nested'].includes(k))).toEqual(['value']);
	});

	it('omits value, and only value, when the CLI cannot write the argument', async () => {
		recordSimulations();
		const scanned = await scan();
		const symbol = {...scanned, functions: [{name: 'tag', params: [{name: 'label', type: xdr.ScSpecTypeDef.scSpecTypeSymbol()}], hasReturn: false, outputs: []}]};
		const report = await runFuzz(symbol, {...options, seed: 1}, REPORT_ID, NOW);
		const oversize = report.invocations.find(i => i.vectorName === 'label::OVERSIZE_SYMBOL')!;
		expect(oversize.inputs[0]).toEqual({param: 'label', rule: 'attack:OVERSIZE_SYMBOL', source: 'type_boundary', seeded: true});
		expect(report.invocations.find(i => i.vectorName === 'label::LONG_SYMBOL')!.inputs[0]!.value).toBe(`"${'a'.repeat(32)}"`);
		// XDR cannot carry it either, so this vector never reaches the network.
		expect(oversize.signal).toBe('OPERATIONAL_ERROR');
	});

	it('never writes a secret key, even from a context that was not checked', async () => {
		recordSimulations();
		const secret = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 7)).secret();
		const scanned = await scan();
		const text = {...scanned, functions: [{name: 'memo', params: [{name: 'note', type: xdr.ScSpecTypeDef.scSpecTypeString()}, {name: 'n', type: xdr.ScSpecTypeDef.scSpecTypeU32()}], hasReturn: false, outputs: []}]};
		const context = parseContextConfig({version: 1, knownValues: {note: {type: 'string', value: `key ${secret}`}}});
		const report = await runFuzz(text, {...options, seed: 1, context}, REPORT_ID, NOW);
		const used = report.invocations.filter(i => i.inputs[0]!.configKey === 'knownValues.note');
		expect(used.length).toBeGreaterThan(0);
		for (const i of used) expect(i.inputs[0]).not.toHaveProperty('value');
		expect(JSON.stringify(report)).not.toContain(secret);
	});
});
