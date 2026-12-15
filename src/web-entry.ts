import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { acquireDataLock } from './policy.js'
import { AccountManager } from './server/manager.js'
import { startServer } from './server/http.js'

const here = path.dirname(fileURLToPath(import.meta.url))

try {
	acquireDataLock('browser server')
} catch (e) {
	console.error((e as Error).message)
	process.exit(1)
}

function openBrowser(url: string) {
	if (process.platform === 'win32') {
		execFile('cmd', ['/c', 'start', '', url], () => {})
	} else if (process.platform === 'darwin') {
		execFile('open', [url], () => {})
	} else {
		execFile('xdg-open', [url], () => {})
	}
}

const manager = new AccountManager()
manager.bootSavedAccounts()

const port = Number(process.env.PORT ?? 3456)
const running = await startServer(manager, {
	port,
	webDir: path.join(here, 'web')
})

console.log(`Study WhatsApp (Browser mode) running at:\n  ${running.authUrl}`)
console.log('Press Ctrl+C to stop.')

if (process.env.NO_OPEN !== '1') {
	openBrowser(running.authUrl)
}

const stop = async () => {
	await running.close()
	await manager.shutdown()
	process.exit(0)
}
process.on('SIGINT', () => void stop())
process.on('SIGTERM', () => void stop())
