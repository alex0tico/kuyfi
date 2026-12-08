/** No tool error repeats what the caller sent, whether the schema or the tool refuses it. */
import {readFileSync} from 'node:fs';
import {Client} from '@modelcontextprotocol/client';
import {InMemoryTransport, McpServer} from '@modelcontextprotocol/server';
import {StrKey} from '@stellar/stellar-sdk';
import {beforeAll, describe, expect, it} from 'vitest';
import {contractNotFound, ScanError} from '../src/core/scanner.js';
import {cancelJobInput, contractInput, fuzzContractInput, getReportInput, getStatusInput, reportCardInput, setContextInput} from '../src/schemas.js';
import {cancelJob, fuzzContract, getReport, getStatus, listFunctions, reportCard, scanContractTool, setContext, type ToolContext} from '../src/tools.js';
import {asKv, FakeKv} from './fake_kv.js';
import {MemoryJobRunner} from './memory_jobs.js';

const MARK = 'ZZINJECTEDZZ';
const ID = StrKey.encodeContract(Buffer.alloc(32, 9));
const ADDRESS = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 3));

const TOOLS = {
	list_functions: ['contractInput', contractInput, listFunctions],
	scan_contract: ['contractInput', contractInput, scanContractTool],
	get_report: ['getReportInput', getReportInput, getReport],
	report_card: ['reportCardInput', reportCardInput, reportCard],
	set_context: ['setContextInput', setContextInput, setContext],
	fuzz_contract: ['fuzzContractInput', fuzzContractInput, fuzzContract],
	get_status: ['getStatusInput', getStatusInput, getStatus],
	cancel_job: ['cancelJobInput', cancelJobInput, cancelJob],
} as const;

const wrong = [MARK, 12345678901, true, [MARK], {[MARK]: MARK}];
const context = (extra: object) => ({context: {version: 1, ...extra}});

/** Per tool, inputs that must be refused, each carrying something recognisable. */
const CASES: Record<keyof typeof TOOLS, object[]> = {
	list_functions: [{contract_id: MARK}, {contract_id: ID, network: MARK}, ...wrong.slice(1).map(v => ({contract_id: v}))],
	scan_contract: [{contract_id: MARK}, {contract_id: ID, network: MARK}, ...wrong.slice(1).map(v => ({contract_id: v}))],
	get_report: [{report_id: MARK}, {report_id: ID, format: MARK}, {report_id: {[MARK]: 1}}],
	report_card: [{report_id: MARK}, {report_id: [MARK]}],
	set_context: [
		{[MARK]: 1, ...context({})},
		context({[MARK]: 1}),
		context({roles: {[MARK]: 'not-an-address'}}),
		context({roles: {[MARK]: 5}}),
		context({roles: {admin: MARK}}),
		context({roles: {[`${MARK} bad name`]: ADDRESS}}),
		context({knownValues: {[MARK]: {type: MARK, value: 1}}}),
		context({knownValues: {[MARK]: {type: 'u32', value: MARK}}}),
		context({knownValues: {n: {type: 'u32', value: 1, [MARK]: 1}}}),
		context({knownValues: {[MARK]: MARK}}),
		{context: MARK},
		{context: {version: MARK}},
		{...context({}), seed: MARK},
	],
	fuzz_contract: [
		{contract_id: MARK},
		{contract_id: ID, network: MARK},
		{contract_id: ID, mode: MARK},
		{contract_id: ID, max_vectors: 12345678901},
		{contract_id: ID, max_vectors: MARK},
		{contract_id: ID, seed: -12345678901},
		{contract_id: ID, context_id: MARK},
		{contract_id: ID, fail_on: MARK},
		{contract_id: ID, async: MARK},
		{contract_id: ID, include_hypotheses: MARK},
		{contract_id: ID, [MARK]: MARK},
	],
	get_status: [{job_id: MARK}, {job_id: 12345678901}, {job_id: 'x', [MARK]: 1}],
	cancel_job: [{job_id: MARK}, {job_id: [MARK]}, {job_id: 'x', [MARK]: 1}],
};

let client: Client;
beforeAll(async () => {
	const ctx: ToolContext = {kv: asKv(new FakeKv()), login: 'alice', jobs: new MemoryJobRunner(async () => ({ok: false, retryable: false, message: 'unused'}))};
	const server = new McpServer({name: 'test', version: '0'});
	for (const [name, [, inputSchema, handler]] of Object.entries(TOOLS)) {
		server.registerTool(name, {inputSchema: inputSchema as never}, ((args: never) => handler(ctx, args)) as never);
	}

	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
	client = new Client({name: 'client', version: '0'});
	await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
});

const errorOf = (result: unknown) => (result as {content: Array<{text: string}>}).content[0]!.text;

describe('no tool error repeats the input', () => {
	it('uses the schemas index.ts registers', () => {
		const index = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
		const registered = [...index.matchAll(/registerTool\(\s*["'](\w+)["'][\s\S]*?inputSchema: (\w+),/g)].map(m => [m[1], m[2]]);
		expect(Object.fromEntries(registered)).toEqual(Object.fromEntries(Object.entries(TOOLS).map(([name, [schema]]) => [name, schema])));
	});

	it.each(Object.keys(TOOLS) as Array<keyof typeof TOOLS>)('%s', async name => {
		for (const args of CASES[name]) {
			const result = await client.callTool({name, arguments: args as Record<string, unknown>});
			const sent = JSON.stringify(args);
			expect(result.isError, sent).toBe(true);
			const message = errorOf(result);
			expect(message, sent).not.toContain(MARK);
			expect(message, sent).not.toContain('12345678901');
			expect(message, sent).not.toContain(ID);
		}
	});

	it('says which field is wrong and what is accepted', async () => {
		const say = async (name: string, args: Record<string, unknown>) => errorOf(await client.callTool({name, arguments: args}));
		expect(await say('fuzz_contract', {contract_id: ID, network: MARK})).toContain('Invalid network: the only accepted value is "testnet"');
		expect(await say('fuzz_contract', {contract_id: ID, mode: MARK})).toContain('Invalid mode: the only accepted value is "simulate"');
		expect(await say('fuzz_contract', {contract_id: ID, fail_on: MARK})).toMatch(/fail_on: .*"info"\|"low"\|"medium"\|"high"\|"critical"/);
		expect(await say('get_report', {report_id: 'x', format: MARK})).toMatch(/format: .*"json"\|"markdown"/);
		expect(await say('get_status', {job_id: 'x', [MARK]: 1})).toContain('1 unrecognized field(s). Accepted: job_id.');
		expect(await say('set_context', context({roles: {[MARK]: 5}}))).toContain('context.roles[1]: ');
		expect(await say('set_context', context({knownValues: {n: {type: 'u32', value: 1, [MARK]: 1}}}))).toContain('Accepted: type, value.');
		expect(await say('set_context', context({roles: {ok: ADDRESS, admin: MARK}}))).toContain('context.roles[2] is not a valid Stellar address');
	});

	it.each([
		['fuzz_contract', {contract_id: MARK}, /Invalid contract_id: .*56-character/],
		['fuzz_contract', {contract_id: ID, network: MARK}, /Invalid network: .*"testnet"/],
		['fuzz_contract', {contract_id: ID, mode: MARK}, /Invalid mode: .*"simulate"/],
		['fuzz_contract', {contract_id: ID, max_vectors: 12345678901}, /max_vectors.*(between 1 and 50|<=)/],
		['fuzz_contract', {contract_id: ID, seed: MARK}, /seed: .*expected number/],
		['fuzz_contract', {contract_id: ID, context_id: MARK}, /Invalid context_id: .*set_context/],
		['fuzz_contract', {contract_id: ID, async: MARK}, /async: .*expected boolean/],
		['get_report', {report_id: MARK}, /Invalid report_id: .*scan_contract or fuzz_contract/],
		['report_card', {report_id: MARK}, /Invalid report_id: /],
		['get_status', {job_id: MARK}, /Invalid job_id: .*async=true/],
		['cancel_job', {job_id: MARK}, /Invalid job_id: .*async=true/],
		['set_context', context({knownValues: {a: {type: 'u32', value: 1}, [MARK]: {type: MARK, value: 1}}}), /context\.knownValues\[2\]\.type: .*"address"\|"u32"/],
		['set_context', context({knownValues: {a: {type: 'u32', value: 1}, [MARK]: {type: 'u32', value: [MARK]}}}), /context\.knownValues\[2\]\.value: .*a string, a number or a boolean/],
		['set_context', context({knownValues: {[MARK]: {type: 'u32', value: MARK}}}), /context\.knownValues\[1\]\.value must be an integer/],
		['set_context', {context: {version: MARK}}, /context\.version: .*expected 1/],
		['set_context', context({roles: MARK}), /context\.roles: .*expected record/],
	])('%s %j names the field and what it accepts', async (name, args, expected) => {
		const message = errorOf(await client.callTool({name, arguments: args as Record<string, unknown>}));
		expect(message).toMatch(expected);
		expect(message).not.toContain(MARK);
	});

	it.each([
		['not found', contractNotFound(ID)],
		['an unknown RPC failure that quotes the id', new ScanError('UNKNOWN', `no entry for ${ID}`)],
	])('a scan that fails (%s) does not repeat the contract_id', async (_label, error) => {
		const ctx: ToolContext = {kv: asKv(new FakeKv()), login: 'alice', scan: () => Promise.reject(error)};
		for (const result of [await listFunctions(ctx, {contract_id: ID}), await scanContractTool(ctx, {contract_id: ID}), await fuzzContract(ctx, {contract_id: ID})]) {
			expect(result.isError).toBe(true);
			expect(errorOf(result)).not.toContain(ID);
		}
	});
});
