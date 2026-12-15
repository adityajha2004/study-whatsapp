// Bundles the Electron app into dist/. Run with: npm run build
import { build } from 'esbuild'
import fs from 'node:fs'

fs.rmSync('dist', { recursive: true, force: true })
const common = { bundle: true, sourcemap: true, logLevel: 'warning' }
await Promise.all([
	// Main process: ESM, node_modules loaded at runtime (Baileys stays unbundled).
	build({ ...common, entryPoints: ['src/app/main.ts'], outfile: 'dist/main.js', platform: 'node', format: 'esm', packages: 'external', target: 'node22' }),
	// Sandboxed preloads must be CommonJS.
	build({ ...common, entryPoints: ['src/app/preload.ts'], outfile: 'dist/preload.cjs', platform: 'node', format: 'cjs', external: ['electron'] }),
	build({ ...common, entryPoints: ['src/app/renderer/renderer.ts'], outfile: 'dist/renderer.js', platform: 'browser', format: 'iife', target: 'chrome120' })
])
for (const f of ['index.html', 'styles.css']) fs.copyFileSync(`src/app/renderer/${f}`, `dist/${f}`)
console.log('built dist/')
