import { contextBridge, ipcRenderer } from 'electron'

const methods = [
	'accounts', 'addAccount', 'relink', 'logout', 'forget',
	'chats', 'chat', 'contacts', 'syncContacts', 'messages', 'openChat', 'send', 'resolveChat',
	'policy', 'setListed', 'setCallMode', 'setAllowUnknown', 'setStudy',
	'calls', 'receipts', 'release'
]
const events = new Set(['refresh', 'qr', 'toast', 'open-chat'])

const api: Record<string, unknown> = {}
for (const m of methods) api[m] = (...args: unknown[]) => ipcRenderer.invoke(`api:${m}`, ...args)
api.on = (event: string, cb: (payload: unknown) => void) => {
	if (!events.has(event)) throw new Error(`Unknown event ${event}`)
	ipcRenderer.on(event, (_e, payload) => cb(payload))
}

contextBridge.exposeInMainWorld('api', api)
