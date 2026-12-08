import {defineConfig} from 'vitest/config';

export default defineConfig({
	test: {
		include: ['test/**/*.test.ts'],
		environment: 'node',
		// Lets a test replace "cloudflare:workers", which the OAuth library imports.
		server: {deps: {inline: ['@cloudflare/workers-oauth-provider']}},
	},
});
