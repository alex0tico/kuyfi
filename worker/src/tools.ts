import {rpc as SorobanRpc} from '@stellar/stellar-sdk';
import {ContextConfigError, parseContextConfig} from './core/context_config.js';
import type {ContextConfig} from './core/context_config.js';
import {runFuzz, SCAN_SUBREQUESTS} from './core/fuzz_runner.js';
import {DEFAULT_FAIL_ON, evaluateGate, FAIL_ON_LEVELS} from './core/gate.js';
import type {FailOn, GateSettings} from './core/gate.js';
import {assertTestnet, parseContractId, parseMaxVectors, parseMode, parseSeed, SECRET_KEY_MESSAGE, containsSecretKey, testnetRpcUrl, ToolError} from './core/guards.js';
import {buildScanReport, toPublicFunction} from './core/public_scan.js';
import {scanContract, ScanError} from './core/scanner.js';
import type {ScanResult} from './core/scanner.js';
import {isJobId, MAX_JOB_ATTEMPTS, newJobId} from './core/jobs.js';
import type {AttemptOutcome, JobRecord, JobRunner, JobSpec} from './core/jobs.js';
import {buildCardModel, buildCardSvg, cardText} from './core/report_card.js';
import {reportMarkdown} from './core/report_markdown.js';
import {consumeQuota, deleteReport, kvQuota, loadContext, loadReport, newContextId, newReportId, saveContext, saveReport} from './core/storage.js';
import type {QuotaBucket, QuotaCounter} from './core/storage.js';

export const FUZZ_PER_HOUR = 20;
export const SCAN_PER_HOUR = 60;
export const CONTEXT_PER_HOUR = 30;
/** Roles + known values per context: keeps each KV entry small. */
export const MAX_CONTEXT_ENTRIES = 50;
const DEFAULT_SUBREQUEST_BUDGET = 50; // Workers Free plan; raise via SUBREQUEST_BUDGET on a paid plan.

export interface ToolContext {
	kv: KVNamespace;
	/** GitHub login from the OAuth session. Required: every tool is per-user. */
	login: string | undefined;
	subrequestBudget?: number;
	/** Injectable for tests: SVG -> PNG. Production loads resvg-wasm lazily. */
	renderPng?: (svg: string) => Promise<Uint8Array>;
	/** Injectable for tests: official logo file contents. */
	logoSvg?: string;
	/** Injectable for tests; production uses the Testnet RPC. */
	scan?: (contractId: string) => Promise<ScanResult>;
	/** Asynchronous runs (fuzz_contract async=true, get_status). Durable Objects in production, in memory in tests. */
	jobs?: JobRunner;
	/** Hourly limits. A Durable Object in production; absent, KV (not atomic). */
	quota?: QuotaCounter;
}

/** What a fuzz run needs besides its arguments: shared by the tool call and by a job's alarm. */
export type FuzzDeps = Pick<ToolContext, 'kv' | 'scan' | 'subrequestBudget'>;

/** SUBREQUEST_BUDGET var -> budget, or undefined to use the default. */
export function parseSubrequestBudget(raw: string | undefined): number | undefined {
	const budget = Number(raw);
	return Number.isInteger(budget) && budget > 0 ? budget : undefined;
}

export interface ToolResult {
	[key: string]: unknown;
	content: Array<{type: 'text'; text: string} | {type: 'image'; data: string; mimeType: 'image/png'}>;
	isError?: boolean;
}

const ok = (value: unknown): ToolResult => ({content: [{type: 'text', text: JSON.stringify(value, null, 2)}]});
const fail = (message: string): ToolResult => ({content: [{type: 'text', text: message}], isError: true});

function requireLogin(ctx: ToolContext): string {
	if (!ctx.login) throw new ToolError('Authentication required: sign in with GitHub to use this tool.');
	return ctx.login;
}

/** Counts one call against the user's hourly limit. */
function spend(ctx: ToolContext, login: string, bucket: QuotaBucket, limit: number) {
	return consumeQuota(ctx.quota ?? kvQuota(ctx.kv), login, bucket, limit);
}

async function doScan(ctx: FuzzDeps, contractId: string): Promise<ScanResult> {
	if (ctx.scan) return ctx.scan(contractId);
	return scanContract(contractId, new SorobanRpc.Server(testnetRpcUrl(), {allowHttp: false}));
}

export const CONTRACT_NOT_FOUND = 'Contract not found on Testnet: check that contract_id is deployed there.';

function describeScanError(error: ScanError): string {
	switch (error.code) {
		case 'CONTRACT_NOT_FOUND':
			// The scanner's message quotes the contract_id; errors here never repeat the input.
			return CONTRACT_NOT_FOUND;
		case 'XDR_ALIGN_FAILURE':
			return 'The contract wasm has no readable contract spec (contractspecv0 section missing or malformed).';
		case 'RPC_UNAVAILABLE':
			return 'The Testnet RPC is unavailable right now. Try again shortly.';
		default:
			// An RPC message may quote the address that was asked for.
			return `Scan failed: ${error.message.replace(/[CG][A-Z2-7]{55}/g, '[address]')}`;
	}
}

async function guarded(fn: () => Promise<ToolResult>): Promise<ToolResult> {
	try {
		return await fn();
	} catch (error) {
		if (error instanceof ToolError) return fail(error.message);
		if (error instanceof ScanError) return fail(describeScanError(error));
		console.error('tool failure', error instanceof Error ? error.name : 'unknown');
		return fail('Unexpected error while running the tool.');
	}
}

export function listFunctions(ctx: ToolContext, args: {contract_id: string; network?: string}): Promise<ToolResult> {
	return guarded(async () => {
		const login = requireLogin(ctx);
		assertTestnet(args.network);
		const contractId = parseContractId(args.contract_id);
		await spend(ctx, login, 'scan', SCAN_PER_HOUR);
		const scan = await doScan(ctx, contractId);
		return ok({contract_id: contractId, network: 'testnet', functions: scan.functions.map(toPublicFunction)});
	});
}

export function scanContractTool(ctx: ToolContext, args: {contract_id: string; network?: string}): Promise<ToolResult> {
	return guarded(async () => {
		const login = requireLogin(ctx);
		assertTestnet(args.network);
		const contractId = parseContractId(args.contract_id);
		await spend(ctx, login, 'scan', SCAN_PER_HOUR);
		const scan = await doScan(ctx, contractId);
		const report = buildScanReport(scan, newReportId());
		await saveReport(ctx.kv, login, report);
		return ok({report_id: report.reportId, expires_in: '24h', ...report});
	});
}

export function getReport(ctx: ToolContext, args: {report_id: string; format?: 'json' | 'markdown'}): Promise<ToolResult> {
	return guarded(async () => {
		const login = requireLogin(ctx);
		// The owner rule is applied here, before the format is looked at.
		const report = await loadReport(ctx.kv, login, args.report_id);
		if (args.format !== 'markdown') return ok(report);
		if ((report as {kind?: string}).kind !== 'fuzz') throw new ToolError('Markdown is only available for fuzz reports; use format "json" for this one.');
		return {content: [{type: 'text', text: reportMarkdown(report)}]};
	});
}

function toBase64(bytes: Uint8Array): string {
	let binary = '';
	for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(binary);
}

/** A PNG summary card for one of the caller's own reports, plus the same summary as text. */
export function reportCard(ctx: ToolContext, args: {report_id: string}): Promise<ToolResult> {
	return guarded(async () => {
		const login = requireLogin(ctx);
		// Same loader and owner rule as get_report.
		const report = await loadReport(ctx.kv, login, args.report_id);
		let model;
		try {
			model = buildCardModel(report);
		} catch {
			throw new ToolError('This report cannot be summarized as a card.');
		}

		const summary = cardText(model);
		try {
			let png: Uint8Array;
			if (ctx.renderPng) {
				png = await ctx.renderPng(buildCardSvg(model, {logoSvg: ctx.logoSvg ?? null}));
			} else {
				const worker = await import('./card_worker.js');
				png = await worker.renderCardPng(buildCardSvg(model, {logoSvg: worker.LOGO_SVG}));
			}

			return {content: [{type: 'image', data: toBase64(png), mimeType: 'image/png'}, {type: 'text', text: summary}]};
		} catch (error) {
			console.error('report_card render failed', error instanceof Error ? error.name : 'unknown');
			// The text summary still carries everything the image would.
			return {content: [{type: 'text', text: `${summary}\n\n(The image could not be generated.)`}]};
		}
	});
}

/**
 * Validates and saves a campaign context (roles, known values, optional seed)
 * for 24 h, private to its creator. Returns the context_id for fuzz_contract.
 */
export function setContext(ctx: ToolContext, args: {context: unknown; seed?: number}): Promise<ToolResult> {
	return guarded(async () => {
		const login = requireLogin(ctx);
		// First: later errors quote key names, and nothing holding a secret may be saved.
		if (containsSecretKey(args)) throw new ToolError(SECRET_KEY_MESSAGE);
		const seed = parseSeed(args.seed);
		let context;
		try {
			context = parseContextConfig(args.context);
		} catch (error) {
			if (error instanceof ContextConfigError) throw new ToolError(error.message);
			throw error;
		}

		const keys = [...Object.keys(context.roles).map(k => `roles.${k}`), ...Object.keys(context.knownValues).map(k => `knownValues.${k}`)];
		if (keys.length > MAX_CONTEXT_ENTRIES) {
			throw new ToolError(`A context may hold at most ${MAX_CONTEXT_ENTRIES} roles and known values in total (got ${keys.length}).`);
		}

		await spend(ctx, login, 'context', CONTEXT_PER_HOUR);
		const contextId = newContextId();
		await saveContext(ctx.kv, login, {contextId, context, ...(seed === undefined ? {} : {seed})});
		return ok({
			context_id: contextId,
			expires_in: '24h',
			keys,
			seed: seed ?? null,
			note:
				'Pass context_id to fuzz_contract. A key replaces a generated value only for a parameter with the same name and type; keys that match nothing are listed in the report as context.keysUnused. ' +
				(seed === undefined
					? 'No seed is fixed: each run generates one and records it in its report.'
					: 'This seed is used by every run with this context unless fuzz_contract is given its own seed.'),
		});
	});
}

interface FuzzSpec {
	contractId: string;
	maxVectors: number;
	seed?: number;
	context?: ContextConfig;
	contextId?: string;
	jobId?: string;
	gate?: GateSettings;
}

/** The gate settings of a call, defaults applied. An unknown fail_on is refused, never replaced. */
function parseGateSettings(args: {fail_on?: string; include_hypotheses?: boolean; include_inconclusive?: boolean}): Required<GateSettings> {
	const failOn = args.fail_on ?? DEFAULT_FAIL_ON;
	if (!(FAIL_ON_LEVELS as readonly string[]).includes(failOn)) {
		throw new ToolError(`fail_on must be one of ${FAIL_ON_LEVELS.join(', ')}.`);
	}

	return {failOn: failOn as FailOn, includeHypotheses: args.include_hypotheses === true, includeInconclusive: args.include_inconclusive === true};
}

const neverCancelled = async () => false;

/** Scan + simulate + store: the same code for a direct call and for a job. A cancelled job keeps no report. */
async function fuzzAndSave(deps: FuzzDeps, owner: string, spec: FuzzSpec, isCancelled = neverCancelled) {
	const scan = await doScan(deps, spec.contractId);
	const fuzz = await runFuzz(
		scan,
		{
			maxVectors: spec.maxVectors,
			subrequestBudget: deps.subrequestBudget ?? DEFAULT_SUBREQUEST_BUDGET,
			...(spec.seed === undefined ? {} : {seed: spec.seed}),
			...(spec.context ? {context: spec.context} : {}),
		},
		newReportId(),
	);
	// Same run, same incomplete causes: only what counts against the gate depends on the request.
	const gate = evaluateGate({...fuzz, incomplete: fuzz.gate.incomplete}, spec.gate);
	// The stored report names its context and job, so get_report shows what drove the run.
	const report = {...fuzz, gate, ...(spec.contextId ? {contextId: spec.contextId} : {}), ...(spec.jobId ? {jobId: spec.jobId} : {})};
	if (!(await isCancelled())) {
		await saveReport(deps.kv, owner, report);
		// The cancel may have arrived while the report was being written.
		if (await isCancelled()) await deleteReport(deps.kv, report.reportId);
	}

	return report;
}

/**
 * One attempt of a job, run from its Durable Object alarm. Errors that will
 * not change on retry (no such contract, unreadable spec, invalid input) are
 * permanent; RPC and other failures are transient and retried by the job.
 */
export async function executeFuzzJob(deps: FuzzDeps, spec: JobSpec, isCancelled?: () => Promise<boolean>): Promise<AttemptOutcome> {
	try {
		// For a cancelled job the report was not kept; JobMachine drops this outcome.
		const report = await fuzzAndSave(deps, spec.owner, spec, isCancelled);
		return {ok: true, reportId: report.reportId};
	} catch (error) {
		if (error instanceof ToolError) return {ok: false, retryable: false, message: error.message};
		if (error instanceof ScanError) {
			const permanent = error.code === 'CONTRACT_NOT_FOUND' || error.code === 'XDR_ALIGN_FAILURE';
			return {ok: false, retryable: !permanent, message: describeScanError(error)};
		}

		console.error('job attempt failure', error instanceof Error ? error.name : 'unknown');
		return {ok: false, retryable: true, message: 'Unexpected error while running the job.'};
	}
}

/** Calls to a job's start before giving up (the first request to a new Durable Object can fail). */
export const ENQUEUE_ATTEMPTS = 3;

async function startJob(jobs: JobRunner, spec: JobSpec): Promise<JobRecord> {
	let last: unknown;
	for (let i = 0; i < ENQUEUE_ATTEMPTS; i++) {
		try {
			return await jobs.start(spec);
		} catch (error) {
			last = error;
		}
	}

	console.error('job enqueue failed', last instanceof Error ? last.name : 'unknown');
	throw new ToolError(
		`Could not queue the job: the job service did not answer after ${ENQUEUE_ATTEMPTS} attempts. Nothing was run, but this call counted toward your hourly fuzz limit. Try again in a moment.`,
	);
}

export function fuzzContract(
	ctx: ToolContext,
	args: {
		contract_id: string;
		mode?: string;
		max_vectors?: number;
		network?: string;
		context_id?: string;
		seed?: number;
		fail_on?: string;
		include_hypotheses?: boolean;
		include_inconclusive?: boolean;
		async?: boolean;
	},
): Promise<ToolResult> {
	return guarded(async () => {
		const login = requireLogin(ctx);
		assertTestnet(args.network);
		parseMode(args.mode);
		const contractId = parseContractId(args.contract_id);
		const maxVectors = parseMaxVectors(args.max_vectors);
		const seedArg = parseSeed(args.seed);
		const gate = parseGateSettings(args);
		if (args.async && !ctx.jobs) throw new ToolError('Asynchronous runs are not available on this server. Call fuzz_contract without async.');
		// Before the quota: a wrong, expired or foreign context_id costs no run.
		const saved = args.context_id === undefined ? undefined : await loadContext(ctx.kv, login, args.context_id);
		const quota = await spend(ctx, login, 'fuzz', FUZZ_PER_HOUR);
		// The call's seed wins over the one fixed in the context; neither: runFuzz generates one.
		const seed = seedArg ?? saved?.seed;
		const spec: FuzzSpec = {
			contractId,
			maxVectors,
			gate,
			...(seed === undefined ? {} : {seed}),
			...(saved ? {context: saved.context, contextId: saved.contextId} : {}),
		};
		const usage = {fuzz_calls_this_hour: `${quota.used}/${quota.limit}`, ...(saved ? {context_id: saved.contextId} : {})};

		if (args.async) {
			// The quota is used here, once: retries of the job never use it again.
			const job = await startJob(ctx.jobs!, {...spec, jobId: newJobId(), owner: login});
			return ok({
				job_id: job.spec.jobId,
				status: job.status,
				...usage,
				note: 'Queued. Call get_status with this job_id; when the status is "done" it returns the report_id for get_report.',
			});
		}

		const report = await fuzzAndSave(ctx, login, spec);
		return ok({report_id: report.reportId, expires_in: '24h', ...usage, ...report});
	});
}

/** What get_status shows: the job's own fields plus a hint for the next step; never the owner. */
function publicJob(record: JobRecord) {
	const {spec} = record;
	const base = {
		job_id: spec.jobId,
		status: record.status,
		contract_id: spec.contractId,
		max_vectors: spec.maxVectors,
		...(spec.contextId ? {context_id: spec.contextId} : {}),
		seed: spec.seed ?? null,
		attempts: record.attempts,
		max_attempts: MAX_JOB_ATTEMPTS,
		created_at: record.createdAt,
		updated_at: record.updatedAt,
	};
	switch (record.status) {
		case 'queued':
			return record.attempts === 0
				? {...base, next: 'Waiting to start. Check again in a few seconds.'}
				: {
						...base,
						last_error: record.lastError,
						next: `Attempt ${record.attempts} failed; attempt ${record.attempts + 1} of ${MAX_JOB_ATTEMPTS} is scheduled. Check again in a few seconds.`,
					};
		case 'running':
			return {...base, next: 'Running. Check again in a few seconds.'};
		case 'done':
			return {...base, report_id: record.reportId, next: 'Call get_report (or report_card) with report_id. The report expires 24 hours after it was created.'};
		case 'cancelled':
			return {...base, next: 'Cancelled. Nothing more will run for this job.'};
		case 'failed':
			return {...base, error: record.error, next: 'Nothing more will run for this job. If the cause is in the request, fix it; otherwise queue a new run later.'};
	}
}

/** One of the caller's own jobs, by id; throws for an invalid id or a job the caller cannot see. */
async function loadOwnJob(ctx: ToolContext, login: string, jobId: string): Promise<{jobs: JobRunner; record: JobRecord}> {
	// Checked before any Durable Object is addressed.
	if (!isJobId(jobId)) throw new ToolError('Invalid job_id: expected the job_id returned by fuzz_contract with async=true.');
	if (!ctx.jobs) throw new ToolError('Asynchronous runs are not available on this server.');
	const record = await ctx.jobs.status(jobId);
	// Same answer for "missing", "expired" and "someone else's": do not reveal which.
	if (!record || record.spec.owner !== login) throw new ToolError(JOB_NOT_FOUND);
	return {jobs: ctx.jobs, record};
}

const JOB_NOT_FOUND = 'Job not found. Jobs are kept for 24 hours after they finish and are only visible to the user who created them.';

/** Status of one of the caller's asynchronous jobs. */
export function getStatus(ctx: ToolContext, args: {job_id: string}): Promise<ToolResult> {
	return guarded(async () => {
		const login = requireLogin(ctx);
		const {record} = await loadOwnJob(ctx, login, args.job_id);
		return ok(publicJob(record));
	});
}

/** Cancels one of the caller's jobs; a finished one is returned unchanged. The fuzz quota is not given back. */
export function cancelJob(ctx: ToolContext, args: {job_id: string}): Promise<ToolResult> {
	return guarded(async () => {
		const login = requireLogin(ctx);
		// Ownership first: JobRunner.cancel does not check it.
		const {jobs} = await loadOwnJob(ctx, login, args.job_id);
		const record = await jobs.cancel(args.job_id);
		if (!record) throw new ToolError(JOB_NOT_FOUND); // it expired in between
		return ok(publicJob(record));
	});
}

export {SCAN_SUBREQUESTS};
