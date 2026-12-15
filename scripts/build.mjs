// Bundles the Web server, Electron shell, and WhatsApp-style Web UI into dist/.
// Run with: npm run build
import { build } from 'esbuild'
import fs from 'node:fs'

fs.rmSync('dist', { recursive: true, force: true })
fs.mkdirSync('dist/web', { recursive: true })

const common = { bundle: true, sourcemap: true, logLevel: 'warning' }

await Promise.all([
	// Electron desktop shell (ESM; node_modules loaded at runtime so Baileys stays unbundled).
	build({ ...common, entryPoints: ['src/app/bootstrap.ts'], outfile: 'dist/main.js', platform: 'node', format: 'esm', packages: 'external', target: 'node20' }),
	// Browser-mode server entrypoint.
	build({ ...common, entryPoints: ['src/web-entry.ts'], outfile: 'dist/web-entry.js', platform: 'node', format: 'esm', packages: 'external', target: 'node20' }),
	// Shared browser + Electron frontend bundle.
	build({ ...common, entryPoints: ['src/web/app.ts'], outfile: 'dist/web/app.js', platform: 'browser', format: 'iife', target: 'chrome120' })
])

for (const f of ['index.html', 'styles.css']) {
	fs.copyFileSync(`src/web/${f}`, `dist/web/${f}`)
}
console.log('built dist/')
