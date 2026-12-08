import {Networks} from '@stellar/stellar-sdk';
import {toCliArg} from './cli_args.js';
import type {CliArg} from './cli_args.js';
import {unusedContextKeys} from './context_config.js';
import type {ContextConfig} from './context_config.js';
import {isAdminFunctionByName, fuzzAccessVectors} from './fuzzer_access.js';
import {fuzzFeeVectors} from './fuzzer_fee.js';
import {fuzzLiquidityVectors} from './fuzzer_liquidity.js';
import {fuzzMathVectors} from './fuzzer_math.js';
import type {FuzzResult, FuzzTarget} from './fuzzer_math.js';
import {FAMILIES_NOTE, familyCoverage} from './family_coverage.js';
import type {VectorTally} from './family_coverage.js';
import {evaluateGate, NO_VECTOR_CAUSE} from './gate.js';
import {groupFindings} from './grouped_findings.js';
import {containsSecretKey, HARD_MAX_VECTORS} from './guards.js';
import {TESTNET_RPC_URL} from './network.js';
import {vectorOutcome} from './outcome.js';
import type {VectorFamily, VectorOutcome} from './outcome.js';
import {auditProvenance} from './provenance.js';
import type {InputProvenance, InvocationAudit} from './provenance.js';
import {buildReproduce} from './reproduce.js';
import {SCHEMA_VERSION, TOOL} from './public_scan.js';
import type {Severity, VulnerabilitySignal} from './result_parser.js';
import {BudgetedServer, NOT_RUN} from './router.js';
import type {ScanResult} from './scanner.js';
import type {DiagnosticTraceAnalysis} from './trace_analyzer.js';
import type {UdtRegistry} from './udt_registry.js';
import {Rng, resolveSeed} from './seed.js';

/** Subrequests used before fuzzing starts: the contract instance + code lookups. */
export const SCAN_SUBREQUESTS = 2;
/** Left unused for the one-off requests around the run. */
const SAFETY_MARGIN = 1;

export type FindingStatus = 'supported' | 'hypothesis' | 'inconclusive';

/** Same mapping the CLI uses (FINDING-STATUS): a status says how much is established. */
export function findingStatus(signal: VulnerabilitySignal): FindingStatus | null {
	switch (signal) {
		case 'UNCONTROLLED_PANIC':
			return 'supported';
		case 'POTENTIAL_VULN':
			return 'hypothesis';
		case 'UNEXPECTED_ERROR':
		case 'TIMEOUT':
		case 'SIMULATION_FAIL':
			return 'inconclusive';
		// SECURE and PRECONDITION_FAIL are not findings; NOT_EVALUATED goes to coverage.
		default:
			return null;
	}
}

const DISCLAIMER =
	'Bounded black-box simulation on Testnet. It sends no transactions and does not enforce authorization, so it cannot show that a contract is correct or protected. Not a security guarantee.';

export interface FuzzOptions {
	maxVectors: number;
	/** Subrequests available to this request (50 on the Workers Free plan). */
	subrequestBudget: number;
	/**
	 * Integer 0..2^32-1 that drives every generated test datum (throwaway
	 * addresses, the simulation source key). Absent: one is generated and
	 * recorded in the report so the run can be repeated.
	 */
	seed?: number;
	/** Roles and known values that replace generated scalar parameters by name. */
	context?: ContextConfig;
}

/** Same rule as the CLI: the config keys that some generated input actually used. */
function usedContextKeys(results: FuzzResult[]): string[] {
	const keys = new Set<string>();
	for (const r of results) for (const input of r.inputs ?? []) if (input.configKey) keys.add(input.configKey);
	return [...keys].sort();
}

/** The provenance of one argument plus, when the CLI can write it, the value that was sent. */
export type ReportInput = InputProvenance & {value?: string};

/** Every argument of a vector as the CLI takes it, in parameter order. */
function cliArgs(r: FuzzResult, registry: UdtRegistry): Array<{name: string; cli: CliArg}> {
	return r.target.params.map(({name, type}, i) => {
		const cli = toCliArg(r.args[i]!, type, registry);
		// A context saved before set_context refused secret keys may still hold one.
		return {name, cli: cli.ok && containsSecretKey(cli.raw) ? {ok: false, reason: 'it holds a secret key'} : cli};
	});
}

/** `value` is the only field added here: parity.mjs compares every other field of an input. */
function inputsWithValues(r: FuzzResult, args: Array<{cli: CliArg}>): ReportInput[] {
	return (r.inputs ?? []).map((input, i) => {
		const cli = args[i]?.cli;
		return cli?.ok ? {...input, value: cli.raw} : input;
	});
}

/** One executed vector, with or without a finding. */
export interface Invocation {
	functionName: string;
	vectorName: string;
	/** The group of rules that generated the vector. */
	family: VectorFamily;
	/** One entry per argument, in parameter order. */
	inputs: ReportInput[];
	/** OPERATIONAL_ERROR (same name as the CLI): the tool or network failed, so it says nothing about the contract. */
	signal: VulnerabilitySignal | 'OPERATIONAL_ERROR';
	outcome: VectorOutcome;
}

const toAudit = (r: FuzzResult): InvocationAudit => ({
	functionName: r.target.functionName,
	vectorName: r.vectorName,
	paramCount: r.target.params.length,
	...(r.inputs ? {inputs: r.inputs} : {}),
});

/** Simulations this request may run, given the requested count and the budget. */
export function simulationAllowance(maxVectors: number, subrequestBudget: number): number {
	const room = Math.max(0, subrequestBudget - SCAN_SUBREQUESTS - SAFETY_MARGIN);
	return Math.min(maxVectors, HARD_MAX_VECTORS, room);
}

interface Row {
	functionName: string;
	vectorName: string;
	signal: VulnerabilitySignal;
	severity: Severity;
	details: string;
	/** Every argument of the invocation, in parameter order. */
	inputs: ReportInput[];
	args: Array<{name: string; cli: CliArg}>;
	family: VectorFamily;
	outcome: VectorOutcome;
	trace: DiagnosticTraceAnalysis;
}

/** What makes a run incomplete. NOT_EVALUATED, inconclusive and SECURE vectors never do. */
export function incompleteCauses(run: {vectorsExecuted: number; skippedByLimit: number; timedOut: number; operationalErrors: number}): string[] {
	const causes: string[] = [];
	if (run.skippedByLimit > 0) causes.push(`${run.skippedByLimit} vector(s) skipped by the run limit`);
	if (run.timedOut > 0) causes.push(`${run.timedOut} vector(s) timed out`);
	if (run.operationalErrors > 0) causes.push(`${run.operationalErrors} operational error(s)`);
	if (run.vectorsExecuted === 0) causes.push(NO_VECTOR_CAUSE);
	return causes;
}

export async function runFuzz(scan: ScanResult, options: FuzzOptions, reportId: string, now: Date = new Date()) {
	const allowed = simulationAllowance(options.maxVectors, options.subrequestBudget);
	const server = new BudgetedServer(TESTNET_RPC_URL, allowed);
	const seed = resolveSeed(options.seed);
	const rng = new Rng(seed.value);
	// Never signs: only its public key is used as the source address of a simulation.
	// Derived from the seed with the CLI's label, so a seed repeats the same source.
	const keypair = rng.fork('keypair').keypair();
	const results: Array<FuzzResult & {family: VectorFamily}> = [];
	const operationalErrors: string[] = [];
	const tallies: VectorTally[] = [];

	for (const fn of scan.functions) {
		const target: FuzzTarget = {
			contractId: scan.contractId,
			functionName: fn.name,
			params: fn.params,
			isAdminFunction: isAdminFunctionByName(fn.name),
		};
		const fuzzers = [
			['math', fuzzMathVectors],
			['access', fuzzAccessVectors],
			['fee', fuzzFeeVectors],
			['liquidity', fuzzLiquidityVectors],
		] as const;
		for (const [family, run] of fuzzers) {
			const {simulationsRun, simulationsSkipped} = server;
			try {
				// One independent stream per function/family (CLI labels): one family
				// generating more values never shifts what another one generates.
				const vectors = await run(target, keypair, server, scan.udtRegistry, options.context, rng.fork(`${fn.name}:${family}`));
				results.push(...vectors.map(v => ({...v, family})));
			} catch (error) {
				operationalErrors.push(`${fn.name}/${family}: ${error instanceof Error ? error.message : String(error)}`);
			}

			tallies.push({functionName: fn.name, family, executed: server.simulationsRun - simulationsRun, notExecuted: server.simulationsSkipped - simulationsSkipped});
		}
	}

	const executed = results.filter(r => r.result.rawErrorCode !== NOT_RUN);
	const refused = results.filter(r => r.result.rawErrorCode === NOT_RUN);
	const rows: Array<Row & {raw: string | null}> = executed.map(r => {
		const args = cliArgs(r, scan.udtRegistry);
		return {
			functionName: r.result.functionName,
			vectorName: r.result.vectorName,
			signal: r.result.signal,
			severity: r.result.severity,
			details: r.result.details,
			raw: r.result.rawErrorCode,
			inputs: inputsWithValues(r, args),
			args,
			family: r.family,
			outcome: vectorOutcome(r.result, scan.errorNames),
			trace: r.result.evidence.trace,
		};
	});
	// In execution order, so runs can be compared vector by vector, not only by their findings.
	const invocations: Invocation[] = rows.map(r => ({
		functionName: r.functionName,
		vectorName: r.vectorName,
		family: r.family,
		inputs: r.inputs,
		signal: r.raw === 'EXCEPTION' ? 'OPERATIONAL_ERROR' : r.signal,
		outcome: r.outcome,
	}));
	// A tool/network failure is not a finding about the contract.
	const operational = rows.filter(r => r.raw === 'EXCEPTION');
	const classified = rows.filter(r => r.raw !== 'EXCEPTION');

	const flagged = classified.filter(r => findingStatus(r.signal) !== null);
	const findings = flagged.map((r, i) => ({
		id: `KYF-${String(i + 1).padStart(3, '0')}`,
		severity: r.severity,
		status: findingStatus(r.signal)!,
		signal: r.signal,
		functionName: r.functionName,
		vectorName: r.vectorName,
		details: r.details,
		inputs: r.inputs,
		reproduce: buildReproduce({contractId: scan.contractId, source: keypair.publicKey(), functionName: r.functionName, vectorName: r.vectorName, args: r.args}),
	}));
	const byStatus = {supported: 0, hypothesis: 0, inconclusive: 0};
	for (const f of findings) byStatus[f.status]++;
	const notEvaluated = classified.filter(r => r.signal === 'NOT_EVALUATED').map(r => ({functionName: r.functionName, vectorName: r.vectorName, details: r.details}));
	const noFinding = classified.filter(r => r.signal === 'SECURE' || r.signal === 'PRECONDITION_FAIL').length;

	const notGenerated = Math.max(0, allowed - server.simulationsRun - server.simulationsSkipped);
	const vectorNote =
		notGenerated > 0
			? `This contract only has ${server.simulationsRun + server.simulationsSkipped} possible vectors, ${notGenerated} fewer than the ${allowed} allowed for this run. All of them were executed.`
			: server.simulationsSkipped > 0
				? `${server.simulationsSkipped} generated vector(s) were not run because the limit of ${allowed} simulations was reached.`
				: 'Every generated vector was executed.';

	const verdict =
		findings.length === 0
			? 'no findings in this run'
			: `${findings.length} finding(s): ${byStatus.supported} supported, ${byStatus.hypothesis} hypothesis (needs confirmation against the intended policy), ${byStatus.inconclusive} inconclusive`;

	const report = {
		schemaVersion: SCHEMA_VERSION,
		reportId,
		kind: 'fuzz' as const,
		generatedAt: now.toISOString(),
		tool: TOOL,
		target: {contractId: scan.contractId, network: 'testnet' as const, rpcUrl: TESTNET_RPC_URL},
		mode: 'simulate' as const,
		/** Same seed + same contract = same generated test data. */
		seed,
		...(options.context
			? {
					context: {
						keysUsed: usedContextKeys(executed),
						keysUnused: unusedContextKeys(options.context, usedContextKeys(executed)),
					},
				}
			: {}),
		execution: {
			vectorsRequested: options.maxVectors,
			vectorsExecuted: server.simulationsRun,
			/** Vectors the contract's types produced: executed + not run. */
			vectorsGenerated: server.simulationsRun + server.simulationsSkipped,
			/** Generated but not executed because the simulation limit was reached. */
			vectorsNotRun: server.simulationsSkipped,
			/** Allowed simulations that went unused because the contract has no more vectors to generate. */
			vectorsNotGenerated: notGenerated,
			simulationLimit: allowed,
			hardLimit: HARD_MAX_VECTORS,
			subrequestBudget: options.subrequestBudget,
			note: vectorNote,
			cappedBySubrequestBudget: allowed < Math.min(options.maxVectors, HARD_MAX_VECTORS),
			broadcastTransactions: 0,
			networkPassphrase: Networks.TESTNET,
		},
		verdict,
		summary: {
			totalFindings: findings.length,
			byStatus,
			noFinding,
			notEvaluated: notEvaluated.length,
			operationalErrors: operational.length + operationalErrors.length,
		},
		findings,
		/** The same findings gathered by trace; `findings` stays the full list. */
		groupedFindings: groupFindings(findings, flagged.map(r => r.trace)),
		invocations,
		coverage: {
			families: familyCoverage(tallies, rows, allowed),
			familiesNote: FAMILIES_NOTE,
			notEvaluated,
			operationalErrors: [...operational.map(r => `${r.functionName}::${r.vectorName}: ${r.details}`), ...operationalErrors],
			notRun: ['call-order sequences (they need state carried between calls, which a simulation does not keep)'],
		},
		provenance: auditProvenance(executed.map(toAudit), refused.map(toAudit), operational.length),
		disclaimer: DISCLAIMER,
	};
	const incomplete = incompleteCauses({
		vectorsExecuted: server.simulationsRun,
		skippedByLimit: server.simulationsSkipped,
		timedOut: invocations.filter(i => i.signal === 'TIMEOUT').length,
		operationalErrors: report.summary.operationalErrors,
	});
	return {...report, gate: evaluateGate({...report, incomplete})};
}

export type FuzzReport = Awaited<ReturnType<typeof runFuzz>>;
