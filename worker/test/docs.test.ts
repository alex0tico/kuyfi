/** The README and the public pages describe the server that exists. */
import {readFileSync} from 'node:fs';
import {describe, expect, it} from 'vitest';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const tools = [...read('../src/index.ts').matchAll(/registerTool\(\s*["'](\w+)["']/g)].map(m => m[1]!);
const readme = read('../../README.md');
const pages = {
	'README.md': readme,
	'worker/public/llms.txt': read('../public/llms.txt'),
	'docs/mcp (built)': read('../public/docs/md/mcp.md'),
};

describe('install documentation', () => {
	it('the README tool table lists exactly the registered tools', () => {
		const table = readme.slice(readme.indexOf('### Tools'), readme.indexOf('### Report card'));
		expect([...table.matchAll(/^\| `(\w+)` \|/gm)].map(m => m[1]).sort()).toEqual([...tools].sort());
	});

	it.each(Object.entries(pages))('%s: user scope, Authenticate, token and a first prompt with seed 2026', (_name, text) => {
		expect(text).toContain('claude mcp add --scope user --transport http kuyfi ');
		expect(text).not.toContain('claude mcp add --transport');
		expect(text).toMatch(/\/mcp`? (→|->) `?kuyfi`? (→|->) \**Authenticate|`\/mcp`, choose `kuyfi`, then \*\*Authenticate/);
		expect(text).toContain('/tokens');
		expect(text).toContain('Authorization');
		expect(text).toContain('seed 2026');
		for (const name of tools) expect(text).toContain(name);
	});

	it('says that PASS is not "secure"', () => {
		expect(readme).toContain('It does not mean the contract is secure.');
		expect(pages['worker/public/llms.txt']).toMatch(/does not mean the contract is secure/);
		expect(pages['docs/mcp (built)']).toContain('No significa que el contrato sea seguro');
	});
});
