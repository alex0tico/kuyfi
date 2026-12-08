---
title: "Conectar el MCP al server de Kuyfi"
description: "Server MCP remoto: instalación en Claude Code, Cursor y VS Code, herramientas y límites."
slug: "mcp"
source: kuyfi-docs
format: markdown-for-agents
note: "Plain Markdown for LLMs/agents — NOT MDX (Markdown+JSX)."
---

# Conectar el MCP al server de Kuyfi

Canonical button target: `/docs/mcp#connect`

Status: available (hosted, remote). Server: https://kuyfi-mcp.alexbnjmnch.workers.dev/mcp
Simulation only — no transactions are sent. Sign in with GitHub the first time you connect, or use a personal token.

## Claude Code

```bash
claude mcp add --scope user --transport http kuyfi https://kuyfi-mcp.alexbnjmnch.workers.dev/mcp
```

Luego, en Claude Code: /mcp → kuyfi → Authenticate, e inicia sesión con GitHub.

## Cursor

One click: cursor://anysphere.cursor-deeplink/mcp/install?name=kuyfi&config=eyJ1cmwiOiJodHRwczovL2t1eWZpLW1jcC5hbGV4Ym5qbW5jaC53b3JrZXJzLmRldi9tY3AifQ==

Or merge into `~/.cursor/mcp.json` / `.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "kuyfi": {
      "url": "https://kuyfi-mcp.alexbnjmnch.workers.dev/mcp"
    }
  }
}
```

## VS Code

One click: vscode:mcp/install?%7B%22name%22%3A%22kuyfi%22%2C%22type%22%3A%22http%22%2C%22url%22%3A%22https%3A%2F%2Fkuyfi-mcp.alexbnjmnch.workers.dev%2Fmcp%22%7D

Or from the terminal:

```bash
code --add-mcp '{"name":"kuyfi","type":"http","url":"https://kuyfi-mcp.alexbnjmnch.workers.dev/mcp"}'
```

## Token personal

Página de tokens: https://kuyfi-mcp.alexbnjmnch.workers.dev/tokens

- Abre la página de tokens en el navegador e inicia sesión con GitHub.
- Crea un token y cópialo: se muestra una sola vez. Vence en 30 días, puedes tener hasta 5 y revocarlos en la misma página (la revocación puede tardar cerca de un minuto).
- Envíalo como encabezado Authorization: Bearer <TU_TOKEN>. El token actúa como tú y gasta tu cuota: no lo subas a un repositorio ni lo pegues en un chat.

```bash
# Si kuyfi ya está agregado: claude mcp remove kuyfi
claude mcp add --scope user --transport http kuyfi https://kuyfi-mcp.alexbnjmnch.workers.dev/mcp --header "Authorization: Bearer <TU_TOKEN>"
```

```json
{
  "mcpServers": {
    "kuyfi": {
      "url": "https://kuyfi-mcp.alexbnjmnch.workers.dev/mcp",
      "headers": {
        "Authorization": "Bearer <TU_TOKEN>"
      }
    }
  }
}
```

## Tools

- `list_functions` — Lista las funciones de un contrato de Testnet con sus tipos de entrada y de salida.
- `scan_contract` — Devuelve la superficie de ataque (funciones y tipos) y guarda el reporte 24 h con un report_id.
- `set_context` — Guarda roles, valores conocidos y una seed opcional para fuzz_contract y devuelve un context_id (24 h, 30 por hora). Rechaza claves secretas.
- `fuzz_contract` — Genera vectores de ataque y los ejecuta solo en simulación (hasta 50 vectores; 20 corridas por hora y usuario). Acepta context_id, seed, fail_on y async.
- `get_status` — Estado de un trabajo encolado con async=true: queued, running, done (con report_id), failed o cancelled.
- `cancel_job` — Cancela un trabajo encolado o en curso; no guarda reporte y la corrida sigue contando en la cuota.
- `get_report` — Recupera un reporte que creaste antes, en json (por defecto) o markdown; solo lo puede leer quien lo creó.
- `report_card` — Genera una tarjeta PNG con el resumen de un reporte tuyo, más el mismo resumen en texto; solo la ve quien creó el reporte.

## Report card

`report_card` returns a PNG summary card plus the same summary as text; the client decides whether to show the image.
Real output of report_card for scan_contract on the demo contract (Testnet, 2026-10-26). Reports expire after 24 hours.
Illustrative samples: the first uses the figures of a real run on the demo contract but its date and report ID are placeholders; the second is a made-up sample, not a result from a real contract.

## Gate y fail_on

- Cada reporte de fuzz trae un gate: PASS, FAIL o INCOMPLETE.
- FAIL: un hallazgo que cuenta llega a la severidad fail_on (info, low, medium, high o critical; por defecto medium). Cuentan los hallazgos supported; include_hypotheses e include_inconclusive suman los otros estados.
- INCOMPLETE: no hay FAIL, pero faltó parte de la corrida (vectores saltados por el límite, timeouts, errores operativos o ningún vector ejecutado). No equivale a PASS.
- PASS significa que esta corrida no tuvo hallazgos que cuenten. No significa que el contrato sea seguro.

## Reporte en Markdown

- get_report con format="markdown" devuelve un resumen legible de un reporte de fuzz: gate, hallazgos agrupados, cobertura, lo no evaluado o no ejecutado, red, seed y fecha.
- Los hallazgos se agrupan por función, señal, severidad, estado y traza de ejecución. Dos errores distintos con la misma traza podrían quedar en el mismo grupo.
- format="json" (por defecto) devuelve el reporte completo, con todos los hallazgos sin agrupar.

## Reproducir un hallazgo

- Cada hallazgo trae un comando stellar contract invoke con --send=no: solo simula y necesita la Stellar CLI.
- Si un argumento no se puede escribir en la línea de comandos, no hay comando y se indica el motivo.
- Se ejecuta contra el ledger actual, que puede haber cambiado desde la corrida.

## Cobertura por familia

- coverage.families cuenta, por familia (math, access, fee, liquidity) y por función, los vectores generados, ejecutados y no ejecutados.
- De los ejecutados indica cuántos fueron aceptados, rechazados por el contrato (con código y nombre del error), errores de la VM, otros rechazos o sin resultado.
- Un vector rechazado por una validación del contrato no llegó a la lógica que está detrás de esa validación.

## Skill kuyfi-audit

La skill kuyfi-audit guía al agente para auditar un contrato sin exagerar el resultado. La copia en ~/.claude/skills/ sirve para Claude Code y Cursor; para un solo proyecto usa .claude/skills/ dentro de él. Luego pide: /kuyfi-audit seguido del Contract ID.

```bash
git clone --depth 1 --branch instawards-3/mcp https://github.com/alex0tico/kuyfi.git kuyfi-repo
mkdir -p ~/.claude/skills
cp -r kuyfi-repo/skills/kuyfi-audit ~/.claude/skills/
```

https://github.com/alex0tico/kuyfi/tree/instawards-3/mcp/skills/kuyfi-audit

## Primer prompt

```text
/kuyfi-audit <CONTRACT_ID> with seed 2026
```

Sin la skill:

```text
Use Kuyfi to fuzz the Testnet contract <CONTRACT_ID> with seed 2026. Give me the gate, the grouped findings, what was not evaluated and the seed.
```

## Limits

- Cuota: 20 corridas de fuzz_contract por usuario y por hora del reloj UTC (una corrida encolada cuenta aunque se cancele); los reportes duran 24 h.
- Solo Testnet; fuzz_contract solo acepta mode="simulate". No se envía ninguna transacción ni se manejan claves.
- La simulación registra la autorización pero no la aplica: un vector de acceso aceptado queda «no evaluado», y también uno rechazado por una validación ajena a los permisos (por ejemplo, un monto inválido). Eso se juzga por el nombre del error.
- Cuando un vector cambia un argumento, los demás enteros valen 0 y algunos caminos no se alcanzan; el reporte indica dónde eso limitó la corrida.
- La simulación no conserva estado entre llamadas: las secuencias que dependen de estado no se ejercitan.
- Cero hallazgos no es prueba de seguridad: el reporte dice «no findings in this run» y los inconclusos se informan como inconclusos.

## Alternative: CLI and TUI

```bash
npm install -g @kuyfi/kuyfi
kuyfi <CONTRACT_ID> --json
```

Markdown for Agents: /docs/agent-setup
