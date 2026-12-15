import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { app, BrowserWindow, dialog, ipcMain, Notification, shell } from 'electron'
import QRCode from 'qrcode'
import { isJidGroup } from 'baileys'
import { Account, type CallAttempt, type StoredMessage } from '../account.js'
import { acquireDataLock, DATA_DIR, defaultPolicy, loadPolicy, savePolicy, toJid, type AccountPolicy } from '../policy.js'
import type { AccountView, CallView, ChatView, ContactView, MessageView, PolicyList, PolicyView, ReceiptView, StudySummary } from './api.js'

const here = path.dirname(fileURLToPath(import.meta.url))

if (!app.requestSingleInstanceLock()) app.quit()

const policy = loadPolicy()
const accounts = new Map<string, Account>()
let win: BrowserWindow | undefined
/** Which chat the user is looking at (no notifications for it while the window is focused). */
let active: { acc: string; chat: string } | null = null
/** Per account: when study mode was last switched on, and blocked calls since then. */
const studySession = new Map<string, { since: number; blocked: number }>()

const policyFor = (id: string): AccountPolicy => (policy.accounts[id] ??= defaultPolicy())
const send = (channel: string, payload: unknown) => win?.webContents.send(channel, payload)
const refresh = (acc: string, chat?: string) => send('refresh', { acc, chat })
const toast = (acc: string, text: string, level: 'info' | 'warn' = 'info') => send('toast', { acc, text, level })

function get(id: string): Account {
	const a = accounts.get(id)
	if (!a) throw new Error(`No account "${id}"`)
	return a
}

function notify(title: string, body: string, onClick?: () => void, urgent = false) {
	if (!Notification.isSupported()) return
	const n = new Notification({ title, body, silent: false, urgency: urgent ? 'critical' : 'normal' })
	if (onClick) n.on('click', onClick)
	n.show()
}

function focusChat(acc: string, chat: string) {
	if (!win) return
	if (win.isMinimized()) win.restore()
	win.show()
	win.focus()
	send('open-chat', { acc, chat })
}

function addAccount(id: string, connect = true): Account {
	if (accounts.has(id)) return accounts.get(id)!
	policyFor(id)
	savePolicy(policy)
	const acc = new Account(id, () => policyFor(id))
	if (acc.policy.studyMode) studySession.set(id, { since: Date.now(), blocked: 0 })

	acc.on('state', () => refresh(id))
	acc.on('status', (s: string) => {
		if (s.startsWith('scan this QR')) return // the QR dialog covers this
		toast(id, s.replace(/`add [\w-]+`/, 'the Link button').replace(/`forget [\w-]+`/, 'Remove in Rules'), /unlinked|expired|failed/.test(s) ? 'warn' : 'info')
	})
	acc.on('qr', async (qr: string) => send('qr', { acc: id, dataUrl: await QRCode.toDataURL(qr, { margin: 1, width: 280 }) }))
	// Close the QR dialog once linking is over. Not on 'connecting': that state comes
	// right before the first QR and would close the dialog the user just opened.
	acc.on('state', (s: string) => (s === 'open' || s === 'closed' || s === 'logged-out') && send('qr', { acc: id, dataUrl: null }))
	acc.on('contacts-updated', () => refresh(id))
	acc.on('history', (h: { chats: number; contacts: number; messages: number }) =>
		toast(id, `Synced ${h.chats} chats, ${h.contacts} contacts and ${h.messages} messages from the phone.`)
	)
	acc.on('chat-updated', (chat: string) => refresh(id, chat))

	acc.on('message', (m: StoredMessage) => {
		const looking = active?.acc === id && active.chat === m.chat && win?.isFocused()
		if (looking) {
			// Visible on screen: mark read locally (gate decides about the receipt).
			void acc.markRead(m.chat)
			return
		}
		const chatName = acc.displayName(m.chat)
		const who = isJidGroup(m.chat) ? `${m.pushName ?? acc.displayName(m.sender)} @ ${chatName}` : chatName
		notify(`${who} · ${id}`, m.text.slice(0, 140), () => focusChat(id, m.chat))
	})
	acc.on('held', () => refresh(id)) // silent: only the held counter changes
	acc.on('call', (a: CallAttempt) => {
		notify(`📞 ${a.isVideo ? 'Video' : 'Voice'} call · ${id}`, `${acc.displayName(a.from)} is calling. Answer on your phone.`, () => win?.show(), true)
		toast(id, `Incoming call from ${acc.displayName(a.from)}: answer on your phone`)
	})
	acc.on('blocked-call', () => {
		const s = studySession.get(id)
		if (s) s.blocked++
		refresh(id) // silent: counter only
	})
	acc.on('self-read', (chat: string) =>
		toast(id, `Your phone or another device just sent a read receipt in ${acc.displayName(chat)}. This app can't undo that.`, 'warn')
	)

	accounts.set(id, acc)
	if (connect) acc.connect().catch(e => toast(id, `failed to start: ${e}`, 'warn'))
	return acc
}

// ---------- views ----------

function accountView(a: Account): AccountView {
	let unread = 0
	for (const msgs of a.messages.values()) unread += msgs.filter(m => !m.readLocally).length
	return {
		id: a.id,
		state: a.state,
		me: a.sock?.user?.id?.split(':')[0].split('@')[0],
		studyMode: a.policy.studyMode,
		heldCount: [...a.held.values()].reduce((n, m) => n + m.length, 0),
		blockedCallsSinceStudy: studySession.get(a.id)?.blocked ?? 0,
		unread
	}
}

const inList = async (a: Account, list: string[], jid: string) => {
	if (isJidGroup(jid)) return list.includes(jid)
	const ids = await a.identities(jid)
	return list.some(j => ids.has(j))
}

async function chatView(a: Account, jid: string): Promise<ChatView> {
	const msgs = a.messages.get(jid) ?? []
	const held = a.held.get(jid) ?? []
	const last = msgs[msgs.length - 1] ?? held[held.length - 1]
	return {
		jid,
		name: a.displayName(jid),
		phone: isJidGroup(jid) ? undefined : a.phoneOf(jid),
		isGroup: !!isJidGroup(jid),
		lastText: !msgs.length && held.length ? `${held.length} held message(s)` : (last?.text ?? ''),
		lastTs: last?.ts ?? 0,
		unread: msgs.filter(m => !m.readLocally).length,
		held: held.length,
		receipts: await inList(a, a.policy.receiptAllowlist, jid),
		callsAllowed: await inList(a, a.policy.calls.allowlist, jid),
		hold: await inList(a, a.policy.holdChats, jid)
	}
}

async function chatViews(a: Account): Promise<ChatView[]> {
	const jids = new Set([...a.messages.keys(), ...a.held.keys()])
	const out: ChatView[] = []
	for (const jid of jids) out.push(await chatView(a, jid))
	return out.sort((x, y) => y.lastTs - x.lastTs)
}

function contactViews(a: Account): ContactView[] {
	return [...a.contacts.values()]
		.filter(c => !a.isMe(c.jid))
		.map(c => ({
			jid: c.jid,
			name: c.name || c.notify || (c.phone ? `+${c.phone}` : c.jid.split('@')[0]),
			phone: c.phone,
			notify: c.name && c.notify && c.notify !== c.name ? c.notify : undefined,
			saved: !!c.name
		}))
		.sort((x, y) => Number(y.saved) - Number(x.saved) || x.name.localeCompare(y.name))
}

function messageView(a: Account, m: StoredMessage): MessageView {
	return {
		id: m.id,
		fromMe: m.fromMe,
		sender: m.sender,
		senderName: m.fromMe ? 'You' : (m.pushName ?? a.displayName(m.sender)),
		text: m.text,
		ts: m.ts,
		readLocally: m.readLocally,
		status: m.status
	}
}

function policyView(a: Account): PolicyView {
	const named = (list: string[]) => {
		// Lists hold both phone-number and LID forms; show each person once.
		const seen = new Map<string, { jid: string; name: string }>()
		for (const jid of list) {
			const name = a.displayName(jid)
			if (!seen.has(name)) seen.set(name, { jid, name })
		}
		return [...seen.values()]
	}
	const p = a.policy
	return {
		studyMode: p.studyMode,
		callMode: p.calls.mode,
		allowUnknown: p.calls.allowUnknown,
		receiptAllowlist: named(p.receiptAllowlist),
		callAllowlist: named(p.calls.allowlist),
		holdChats: named(p.holdChats)
	}
}

// ---------- IPC ----------

type Handler = (...args: any[]) => unknown
const handlers: Record<string, Handler> = {
	accounts: () => [...accounts.values()].map(accountView),
	addAccount: (id: string) => {
		if (!/^[\w-]{1,32}$/.test(id)) throw new Error('Use letters, digits, - or _ for the account name.')
		const existing = accounts.get(id)
		if (existing) return existing.connect()
		addAccount(id)
	},
	relink: (id: string) => get(id).connect(),
	logout: async (id: string) => {
		const a = get(id)
		await a.sock?.logout().catch(() => {})
		await a.disconnect()
		refresh(id)
	},
	forget: async (id: string) => {
		const a = accounts.get(id)
		if (a?.isLinked) throw new Error(`"${id}" is still linked. Unlink it first.`)
		await a?.disconnect()
		accounts.delete(id)
		delete policy.accounts[id]
		savePolicy(policy)
		fs.rmSync(path.join(DATA_DIR, 'accounts', id), { recursive: true, force: true })
		refresh(id)
	},

	chats: (acc: string) => chatViews(get(acc)),
	chat: (acc: string, jid: string) => chatView(get(acc), jid),
	contacts: (acc: string) => contactViews(get(acc)),
	syncContacts: (acc: string) => get(acc).syncContacts(),
	messages: (acc: string, chat: string) => {
		const a = get(acc)
		return (a.messages.get(chat) ?? []).slice(-300).map(m => messageView(a, m))
	},
	openChat: async (acc: string, chat: string | null) => {
		active = chat ? { acc, chat } : null
		if (!chat) return null
		const r = await get(acc).markRead(chat)
		return { receiptSent: r.receiptSent }
	},
	send: async (acc: string, chat: string, text: string) => {
		const a = get(acc)
		if (!a.sock || a.state !== 'open') throw new Error(`${acc} is not connected.`)
		if (!text.trim()) return
		await a.sock.sendMessage(chat, { text })
	},
	resolveChat: (_acc: string, input: string) => toJid(input),

	policy: (acc: string) => policyView(get(acc)),
	setListed: async (acc: string, list: PolicyList, chat: string, on: boolean) => {
		const a = get(acc)
		const target = list === 'receipt' ? a.policy.receiptAllowlist : list === 'call' ? a.policy.calls.allowlist : a.policy.holdChats
		const ids = isJidGroup(chat) ? new Set([chat]) : await a.identities(chat)
		for (const j of ids) {
			const i = target.indexOf(j)
			if (on && i < 0) target.push(j)
			if (!on && i >= 0) target.splice(i, 1)
		}
		savePolicy(policy)
		refresh(acc, chat)
	},
	setCallMode: (acc: string, mode: 'everyone' | 'allowlist') => {
		get(acc).policy.calls.mode = mode === 'allowlist' ? 'allowlist' : 'everyone'
		savePolicy(policy)
	},
	setAllowUnknown: (acc: string, on: boolean) => {
		get(acc).policy.calls.allowUnknown = !!on
		savePolicy(policy)
	},
	setStudy: (acc: string, on: boolean): StudySummary | null => {
		const a = get(acc)
		a.policy.studyMode = !!on
		savePolicy(policy)
		let summary: StudySummary | null = null
		if (on) studySession.set(acc, { since: Date.now(), blocked: 0 })
		else {
			const s = studySession.get(acc)
			summary = {
				released: a.release(),
				blockedCalls: s?.blocked ?? 0,
				minutes: s ? Math.round((Date.now() - s.since) / 60000) : 0
			}
			studySession.delete(acc)
		}
		refresh(acc)
		return summary
	},

	calls: (acc: string): CallView[] => {
		const a = get(acc)
		return a.log
			.read('calls')
			.filter(c => c.status === 'offer')
			.slice(-200)
			.reverse()
			.map(c => ({ date: c.date, from: c.from, name: a.displayName(c.from), isVideo: c.isVideo, allowed: c.allowed, reason: c.reason }))
	},
	receipts: (acc: string): ReceiptView[] => {
		const a = get(acc)
		const text = (chat: string, id: string) => a.messages.get(chat)?.find(m => m.id === id)?.text
		return a.log
			.read('receipts')
			.slice(-200)
			.reverse()
			.map(r => ({ at: r.at, chat: r.chat, name: a.displayName(r.user ?? r.chat), status: r.status, messageId: r.messageId, text: text(r.chat, r.messageId) }))
	},
	release: (acc: string, chat?: string) => {
		const n = get(acc).release(chat)
		refresh(acc)
		return n
	}
}

for (const [name, fn] of Object.entries(handlers)) {
	ipcMain.handle(`api:${name}`, async (_e, ...args) => fn(...args))
}

// ---------- app lifecycle ----------

function createWindow() {
	win = new BrowserWindow({
		width: 1200,
		height: 780,
		minWidth: 860,
		minHeight: 520,
		title: 'Study WhatsApp',
		backgroundColor: '#0f1115',
		autoHideMenuBar: true,
		webPreferences: {
			preload: path.join(here, 'preload.cjs'),
			contextIsolation: true,
			nodeIntegration: false,
			sandbox: true
		}
	})
	// Links in messages open in the real browser, never inside the app.
	win.webContents.setWindowOpenHandler(({ url }) => {
		if (/^https?:\/\//.test(url)) void shell.openExternal(url)
		return { action: 'deny' }
	})
	win.webContents.on('will-navigate', e => e.preventDefault())
	win.on('blur', () => refresh(active?.acc ?? ''))
	win.on('focus', () => {
		// Coming back to an open chat counts as reading it (locally).
		if (active) void accounts.get(active.acc)?.markRead(active.chat)
	})
	void win.loadFile(path.join(here, 'index.html'))
	// Dev check: STUDY_WA_SNAPSHOT=<file.png> saves a screenshot after load and quits.
	const snap = process.env.STUDY_WA_SNAPSHOT
	if (snap)
		win.webContents.once('did-finish-load', () =>
			setTimeout(async () => {
				const [acc, chat] = (process.env.STUDY_WA_SNAPSHOT_CHAT ?? '').split('|')
				if (chat) {
					send('open-chat', { acc, chat })
					await new Promise(r => setTimeout(r, 1500))
				}
				if (process.env.STUDY_WA_SNAPSHOT_JS) {
					await win!.webContents.executeJavaScript(process.env.STUDY_WA_SNAPSHOT_JS)
					await new Promise(r => setTimeout(r, 1000))
				}
				fs.writeFileSync(snap, (await win!.webContents.capturePage()).toPNG())
				app.quit()
			}, 2500)
		)
}

app.on('second-instance', () => {
	if (win?.isMinimized()) win.restore()
	win?.focus()
})

app.whenReady().then(() => {
	try {
		acquireDataLock('desktop app')
	} catch (e) {
		dialog.showErrorBox('Study WhatsApp', (e as Error).message)
		app.quit()
		return
	}
	app.setAppUserModelId('Study WhatsApp') // needed for Windows notifications
	const accDir = path.join(DATA_DIR, 'accounts')
	if (fs.existsSync(accDir)) {
		for (const id of fs.readdirSync(accDir)) {
			if (!fs.statSync(path.join(accDir, id)).isDirectory()) continue
			const linked = fs.existsSync(path.join(accDir, id, 'auth', 'creds.json'))
			addAccount(id, linked && policyFor(id).keepOnline)
		}
	}
	createWindow()
})

app.on('window-all-closed', async () => {
	for (const a of accounts.values()) await a.disconnect()
	app.quit()
})
