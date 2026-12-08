import { env } from "cloudflare:workers";
import OAuthProvider from "@cloudflare/workers-oauth-provider";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler, getMcpAuthContext } from "agents/mcp/server";
import { z } from "zod";
import { resolveExternalToken, withoutAuthorization } from "./auth";
import { GitHubHandler } from "./github-handler";
import { durableJobRunner } from "./job_object";
import { cancelJobInput, contractId, fuzzContractInput, getStatusInput, network, setContextInput, getReportInput } from "./schemas";
import { cancelJob, fuzzContract, getReport, getStatus, listFunctions, reportCard, scanContractTool, parseSubrequestBudget, setContext, type ToolContext } from "./tools";

export { FuzzJob } from "./job_object";
import type { Props } from "./utils";


function createServer(): McpServer {
	const server = new McpServer({ name: "Kuyfi MCP", version: "0.0.1" });
	const props = getMcpAuthContext()?.props as Props | undefined;
	const budget = parseSubrequestBudget((env as { SUBREQUEST_BUDGET?: string }).SUBREQUEST_BUDGET);
	const ctx: ToolContext = {
		kv: env.OAUTH_KV,
		login: props?.login,
		jobs: durableJobRunner(env.FUZZ_JOBS),
		...(budget === undefined ? {} : { subrequestBudget: budget }),
	};

	server.registerTool(
		"list_functions",
		{
			description: "List the functions of a deployed Soroban contract on Testnet with their input and output types. Read-only.",
			inputSchema: z.object({ contract_id: contractId, network }),
		},
		(args) => listFunctions(ctx, args),
	);

	server.registerTool(
		"scan_contract",
		{
			description:
				"Scan a deployed Soroban contract on Testnet and return its attack surface (functions, types, user-defined types). Saves the report for 24 hours and returns a report_id.",
			inputSchema: z.object({ contract_id: contractId, network }),
		},
		(args) => scanContractTool(ctx, args),
	);

	server.registerTool(
		"get_report",
		{
			description: "Retrieve a report created earlier by you with scan_contract or fuzz_contract. Reports expire after 24 hours and are private to the user who created them. format \"markdown\" gives a readable summary of a fuzz report.",
			inputSchema: getReportInput,
		},
		(args) => getReport(ctx, args),
	);

	server.registerTool(
		"report_card",
		{
			description:
				"Render a PNG summary card (plus the same summary as text) for a report you created with scan_contract or fuzz_contract. Private to the user who created the report; expires with it after 24 hours.",
			inputSchema: z.object({ report_id: z.string().describe("The report_id returned by scan_contract or fuzz_contract.") }),
		},
		(args) => reportCard(ctx, args),
	);

	server.registerTool(
		"set_context",
		{
			description:
				"Save a campaign context for fuzz_contract: roles (name -> address) and known values (name -> typed value) that replace generated inputs for parameters with the same name and type, plus an optional seed. Returns a context_id. Private to you; expires after 24 hours. Limited to 30 per hour per user.",
			inputSchema: setContextInput,
		},
		(args) => setContext(ctx, args),
	);

	server.registerTool(
		"fuzz_contract",
		{
			description:
				'Run generated attack vectors against a Soroban contract on Testnet in SIMULATION only (nothing is signed or sent). Results are findings, inconclusive results and "not evaluated" vectors; zero findings is not a security guarantee. Optional context_id (from set_context) supplies roles and known values; every finding lists the provenance of each input, and the report records the seed so the run can be repeated. The gate field of the report is PASS, FAIL or INCOMPLETE: FAIL when a supported finding reaches fail_on (default medium); include_hypotheses and include_inconclusive make those count too. With async=true it returns a job_id at once; follow it with get_status. Limited to 20 runs per hour per user (an async run counts when it is queued).',
			inputSchema: fuzzContractInput,
		},
		(args) => fuzzContract(ctx, args),
	);

	server.registerTool(
		"get_status",
		{
			description:
				'Status of a job you queued with fuzz_contract async=true: queued, running, done (with report_id for get_report), failed (with the reason) or cancelled. Transient failures are retried automatically, up to 3 attempts. Private to you; kept 24 hours after the job ends.',
			inputSchema: getStatusInput,
		},
		(args) => getStatus(ctx, args),
	);

	server.registerTool(
		"cancel_job",
		{
			description:
				"Cancel a job you queued with fuzz_contract async=true. A queued job will not run; for a running one, simulations already in progress finish but no report is saved. A job that is already done, failed or cancelled is not changed. Returns the job's status. The hourly fuzz limit is not given back. Private to you.",
			inputSchema: cancelJobInput,
		},
		(args) => cancelJob(ctx, args),
	);

	return server;
}

const mcpHandler = createMcpHandler(createServer);
const apiHandler = {
	fetch(request: Request, bindings: Env, ctx: ExecutionContext) {
		return mcpHandler(withoutAuthorization(request), bindings, ctx);
	},
} satisfies ExportedHandler<Env>;

export default new OAuthProvider({
	allowPlainPKCE: false,
	apiHandler,
	apiRoute: "/mcp",
	authorizeEndpoint: "/authorize",
	clientRegistrationEndpoint: "/register",
	defaultHandler: GitHubHandler as unknown as ExportedHandler,
	// Personal access tokens from /tokens, besides the tokens the provider issues.
	resolveExternalToken,
	tokenEndpoint: "/token",
});
