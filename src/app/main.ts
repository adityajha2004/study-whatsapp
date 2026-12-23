import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { app, BrowserWindow, dialog, Notification, shell } from 'electron'
import { acquireDataLock } from '../policy.js'
import { AccountManager } from '../server/manager.js'
import { startServer, type RunningServer } from '../server/http.js'

const here = path.dirname(fileURLToPath(import.meta.url))

if (!app.requestSingleInstanceLock()) {
	// Another copy is running (it gets 'second-instance' and focuses itself): stop here, before any startup code runs.
	app.quit()
	process.exit(0)
}

let win: BrowserWindow | undefined
let running: RunningServer | undefined

const notifications = new Set<Notification>()
const manager = new AccountManager({
	isFocused: () => !!win?.isFocused(),
	onNotify: (title, body, onClick, urgent = false) => {
		if (!Notification.isSupported()) {
			manager.emit('ui-event', { event: 'alert-error', payload: 'Desktop notifications are unavailable.' })
			return
		}
		const n = new Notification({ title, body, silent: false, urgency: urgent ? 'critical' : 'normal' })
		n.on('click', () => {
			if (win) {
				if (win.isMinimized()) win.restore()
				win.show()
				win.focus()
			}
			onClick?.()
		})
		notifications.add(n)
		const release = () => notifications.delete(n)
		n.once('close', release)
		n.once('failed', (_event, reason) => {
			release()
			manager.emit('ui-event', { event: 'alert-error', payload: 'Windows could not show an alert. ' + reason })
		})
		setTimeout(release, 120000).unref()
		n.show()
	}
})

function createWindow(authUrl: string) {
	win = new BrowserWindow({
		width: 1280,
		height: 820,
		minWidth: 880,
		minHeight: 560,
		title: 'WhatsApp X',
		backgroundColor: '#000000',
		autoHideMenuBar: true,
		webPreferences: {
			contextIsolation: true,
			nodeIntegration: false,
			sandbox: true
		}
	})

	// External links open in the user's real browser, never inside the Electron window.
	win.webContents.setWindowOpenHandler(({ url }) => {
		if (/^https?:\/\//.test(url)) void shell.openExternal(url)
		return { action: 'deny' }
	})
	win.webContents.on('will-navigate', (e, url) => {
		if (running && !url.startsWith(running.baseUrl)) {
			e.preventDefault()
			if (/^https?:\/\//.test(url)) void shell.openExternal(url)
		}
	})
	void win.loadURL(authUrl)
}

app.on('second-instance', () => {
	if (win?.isMinimized()) win.restore()
	win?.focus()
})

app.whenReady().then(async () => {
	try {
		acquireDataLock('desktop app')
	} catch (e) {
		dialog.showErrorBox('WhatsApp X', (e as Error).message)
		app.quit()
		return
	}
	app.setAppUserModelId('com.adityajha.studywhatsapp')
	manager.bootSavedAccounts()
	running = await startServer(manager, {
		port: 0, // ephemeral localhost port for Electron shell
		webDir: path.join(here, 'web')
	})
	createWindow(running.authUrl)
})

app.on('window-all-closed', async () => {
	await running?.close()
	await manager.shutdown()
	app.quit()
})
