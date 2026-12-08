import {readFileSync} from 'node:fs';
import {describe, expect, it} from 'vitest';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const skill = read('../../skills/kuyfi-audit/SKILL.md');
const tools = [...read('../src/index.ts').matchAll(/registerTool\(\s*["'](\w+)["']/g)].map(m => m[1]!);

describe('kuyfi-audit skill', () => {
	it('has frontmatter with a name that matches its folder and a description', () => {
		const frontmatter = /^---\n([\s\S]*?)\n---\n/.exec(skill)?.[1];
		expect(frontmatter).toBeDefined();
		expect(frontmatter).toMatch(/^name: kuyfi-audit$/m);
		const description = /^description: (.+)$/m.exec(frontmatter!)?.[1];
		expect(description?.length).toBeGreaterThan(0);
		expect(description!.length).toBeLessThanOrEqual(1024);
		// Unquoted YAML: a colon followed by a space would break the frontmatter.
		expect(description).not.toContain(': ');
	});

	it('names every tool the server registers', () => {
		expect(tools).toContain('fuzz_contract');
		expect(tools.filter(name => !skill.includes(`\`${name}\``))).toEqual([]);
	});

	it('names no tool the server lacks', () => {
		const named = [...skill.matchAll(/`((?:list|scan|get|set|fuzz|cancel|report)_[a-z_]+)`/g)].map(m => m[1]!);
		// report_id is a field, not a tool.
		expect(named.filter(name => !tools.includes(name) && name !== 'report_id')).toEqual([]);
	});
});
