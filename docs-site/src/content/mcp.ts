/** Shared MCP connection copy — single source for HTML docs + Markdown twin. */

export const MCP_STATUS = 'available' as const;

/** Hosted Kuyfi MCP server (streamable HTTP). Simulation only; sign in with GitHub or use a personal token. */
export const MCP_URL = 'https://kuyfi-mcp.alexbnjmnch.workers.dev/mcp';

export const MCP_CLAUDE_CODE = `claude mcp add --scope user --transport http kuyfi ${MCP_URL}`;

export const MCP_AUTH_STEP = 'Luego, en Claude Code: /mcp → kuyfi → Authenticate, e inicia sesión con GitHub.';

/** Personal access tokens, for clients that cannot do the GitHub login. */
export const MCP_TOKENS_URL = MCP_URL.replace(/\/mcp$/, '/tokens');
export const MCP_TOKEN_POINTS = [
	'Abre la página de tokens en el navegador e inicia sesión con GitHub.',
	'Crea un token y cópialo: se muestra una sola vez. Vence en 30 días, puedes tener hasta 5 y revocarlos en la misma página (la revocación puede tardar cerca de un minuto).',
	'Envíalo como encabezado Authorization: Bearer <TU_TOKEN>. El token actúa como tú y gasta tu cuota: no lo subas a un repositorio ni lo pegues en un chat.',
] as const;
export const MCP_TOKEN_CLAUDE_CODE = `# Si kuyfi ya está agregado: claude mcp remove kuyfi
${MCP_CLAUDE_CODE} --header "Authorization: Bearer <TU_TOKEN>"`;
export const MCP_TOKEN_CURSOR = JSON.stringify(
	{mcpServers: {kuyfi: {url: MCP_URL, headers: {Authorization: 'Bearer <TU_TOKEN>'}}}},
	null,
	2,
);

/** A first prompt that can be repeated: the seed fixes the test data. */
export const MCP_FIRST_PROMPT = '/kuyfi-audit <CONTRACT_ID> with seed 2026';
export const MCP_FIRST_PROMPT_NO_SKILL =
	'Use Kuyfi to fuzz the Testnet contract <CONTRACT_ID> with seed 2026. Give me the gate, the grouped findings, what was not evaluated and the seed.';

/** Cursor mcp.json (~/.cursor/mcp.json or .cursor/mcp.json) */
export const MCP_CONFIG_CURSOR = JSON.stringify(
	{mcpServers: {kuyfi: {url: MCP_URL}}},
	null,
	2,
);

const VSCODE_SERVER = JSON.stringify({name: 'kuyfi', type: 'http', url: MCP_URL});
export const MCP_VSCODE_CLI = `code --add-mcp '${VSCODE_SERVER}'`;

/** One-click install links (Cursor deeplink, VS Code URL handler). */
export const MCP_CURSOR_LINK = `cursor://anysphere.cursor-deeplink/mcp/install?name=kuyfi&config=${btoa(JSON.stringify({url: MCP_URL}))}`;
export const MCP_VSCODE_LINK = `vscode:mcp/install?${encodeURIComponent(VSCODE_SERVER)}`;

export const MCP_TOOLS = [
	{
		name: 'list_functions',
		desc: 'Lista las funciones de un contrato de Testnet con sus tipos de entrada y de salida.',
	},
	{
		name: 'scan_contract',
		desc: 'Devuelve la superficie de ataque (funciones y tipos) y guarda el reporte 24 h con un report_id.',
	},
	{
		name: 'set_context',
		desc: 'Guarda roles, valores conocidos y una seed opcional para fuzz_contract y devuelve un context_id (24 h, 30 por hora). Rechaza claves secretas.',
	},
	{
		name: 'fuzz_contract',
		desc: 'Genera vectores de ataque y los ejecuta solo en simulación (hasta 50 vectores; 20 corridas por hora y usuario). Acepta context_id, seed, fail_on y async.',
	},
	{
		name: 'get_status',
		desc: 'Estado de un trabajo encolado con async=true: queued, running, done (con report_id), failed o cancelled.',
	},
	{
		name: 'cancel_job',
		desc: 'Cancela un trabajo encolado o en curso; no guarda reporte y la corrida sigue contando en la cuota.',
	},
	{
		name: 'get_report',
		desc: 'Recupera un reporte que creaste antes, en json (por defecto) o markdown; solo lo puede leer quien lo creó.',
	},
	{
		name: 'report_card',
		desc: 'Genera una tarjeta PNG con el resumen de un reporte tuyo, más el mismo resumen en texto; solo la ve quien creó el reporte.',
	},
] as const;

/** How to read a fuzz run, shared by the HTML page and the Markdown twin. */
export const MCP_GUIDE = [
	{
		id: 'gate',
		title: 'Gate y fail_on',
		points: [
			'Cada reporte de fuzz trae un gate: PASS, FAIL o INCOMPLETE.',
			'FAIL: un hallazgo que cuenta llega a la severidad fail_on (info, low, medium, high o critical; por defecto medium). Cuentan los hallazgos supported; include_hypotheses e include_inconclusive suman los otros estados.',
			'INCOMPLETE: no hay FAIL, pero faltó parte de la corrida (vectores saltados por el límite, timeouts, errores operativos o ningún vector ejecutado). No equivale a PASS.',
			'PASS significa que esta corrida no tuvo hallazgos que cuenten. No significa que el contrato sea seguro.',
		],
	},
	{
		id: 'markdown',
		title: 'Reporte en Markdown',
		points: [
			'get_report con format="markdown" devuelve un resumen legible de un reporte de fuzz: gate, hallazgos agrupados, cobertura, lo no evaluado o no ejecutado, red, seed y fecha.',
			'Los hallazgos se agrupan por función, señal, severidad, estado y traza de ejecución. Dos errores distintos con la misma traza podrían quedar en el mismo grupo.',
			'format="json" (por defecto) devuelve el reporte completo, con todos los hallazgos sin agrupar.',
		],
	},
	{
		id: 'reproduce',
		title: 'Reproducir un hallazgo',
		points: [
			'Cada hallazgo trae un comando stellar contract invoke con --send=no: solo simula y necesita la Stellar CLI.',
			'Si un argumento no se puede escribir en la línea de comandos, no hay comando y se indica el motivo.',
			'Se ejecuta contra el ledger actual, que puede haber cambiado desde la corrida.',
		],
	},
	{
		id: 'coverage',
		title: 'Cobertura por familia',
		points: [
			'coverage.families cuenta, por familia (math, access, fee, liquidity) y por función, los vectores generados, ejecutados y no ejecutados.',
			'De los ejecutados indica cuántos fueron aceptados, rechazados por el contrato (con código y nombre del error), errores de la VM, otros rechazos o sin resultado.',
			'Un vector rechazado por una validación del contrato no llegó a la lógica que está detrás de esa validación.',
		],
	},
] as const;

const REPO = 'https://github.com/alex0tico/kuyfi';
const SKILL_BRANCH = 'instawards-3/mcp';

export const MCP_SKILL_URL = `${REPO}/tree/${SKILL_BRANCH}/skills/kuyfi-audit`;

/** The kuyfi-audit agent skill. Claude Code reads .claude/skills; Cursor reads it too. */
export const MCP_SKILL_INSTALL = `git clone --depth 1 --branch ${SKILL_BRANCH} ${REPO}.git kuyfi-repo
mkdir -p ~/.claude/skills
cp -r kuyfi-repo/skills/kuyfi-audit ~/.claude/skills/`;

export const MCP_SKILL_NOTE =
	'La skill kuyfi-audit guía al agente para auditar un contrato sin exagerar el resultado. La copia en ~/.claude/skills/ sirve para Claude Code y Cursor; para un solo proyecto usa .claude/skills/ dentro de él. Luego pide: /kuyfi-audit seguido del Contract ID.';

/** Honest limits of the hosted server, shared by the HTML page and the Markdown twin. */
export const MCP_LIMITS = [
	'Cuota: 20 corridas de fuzz_contract por usuario y por hora del reloj UTC (una corrida encolada cuenta aunque se cancele); los reportes duran 24 h.',
	'Solo Testnet; fuzz_contract solo acepta mode="simulate". No se envía ninguna transacción ni se manejan claves.',
	'La simulación registra la autorización pero no la aplica: un vector de acceso aceptado queda «no evaluado», y también uno rechazado por una validación ajena a los permisos (por ejemplo, un monto inválido). Eso se juzga por el nombre del error.',
	'Cuando un vector cambia un argumento, los demás enteros valen 0 y algunos caminos no se alcanzan; el reporte indica dónde eso limitó la corrida.',
	'La simulación no conserva estado entre llamadas: las secuencias que dependen de estado no se ejercitan.',
	'Cero hallazgos no es prueba de seguridad: el reporte dice «no findings in this run» y los inconclusos se informan como inconclusos.',
] as const;
