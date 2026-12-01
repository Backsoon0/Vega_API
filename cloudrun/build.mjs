// cloudrun/build.mjs
// Bundle cloudrun/server.ts into dist/server.mjs using esbuild.
// Resolves esbuild from root node_modules (npm) or via vite/wrangler (strict pnpm).

import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);

function loadEsbuild() {
	if (process.env.FORCE_TRANSITIVE_ESBUILD !== '1') {
		try {
			return require('esbuild');
		} catch {
			// Under strict pnpm, esbuild is not hoisted to root node_modules.
		}
	}

	const adminRequire = createRequire(path.resolve('admin-ui/package.json'));
	try {
		const viteDir = path.dirname(adminRequire.resolve('vite'));
		const viteRequire = createRequire(path.join(viteDir, 'package.json'));
		return viteRequire('esbuild');
	} catch {
		const wranglerDir = path.dirname(require.resolve('wrangler'));
		const wranglerRequire = createRequire(path.join(wranglerDir, 'package.json'));
		return wranglerRequire('esbuild');
	}
}

const esbuild = loadEsbuild();

await esbuild.build({
	entryPoints: ['cloudrun/server.ts'],
	bundle: true,
	platform: 'node',
	format: 'esm',
	target: 'node22',
	outfile: 'dist/server.mjs',
	packages: 'external',
	logLevel: 'info',
});
