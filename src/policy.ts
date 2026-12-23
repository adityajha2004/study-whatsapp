import fs from 'node:fs'
import path from 'node:path'
import { jidNormalizedUser } from 'baileys'

/** Override with STUDY_WA_DATA to run against a separate folder (e.g. for UI checks). */
export const DATA_DIR = path.resolve(process.env.STUDY_WA_DATA ?? 'data')
const POLICY_FILE = path.join(DATA_DIR, 'policy.json')

export function checkProfile(id: string, registered: Iterable<string>) {
	if (!/^[\w-]{1,32}$/.test(id) || /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(id) || id in Object.prototype)
		throw new Error('Choose a different account name using letters, digits, - or _.')
	const root = path.join(DATA_DIR, 'accounts')
	const labels = [...registered, ...(fs.existsSync(root) ? fs.readdirSync(root) : [])]
	if (labels.some(label => label !== id && label.toLowerCase() === id.toLowerCase()))
		throw new Error('An account with this name already exists. Choose a distinct name.')
}

export type CallMode = 'everyone' | 'blocklist' | 'allowlist'

export interface AccountPolicy {
	/** Contacts/groups that get real read receipts. Everyone else is "read locally" only. */
	receiptAllowlist: string[]
	calls: {
		mode: CallMode
		allowlist: string[]
		/** Contacts whose calls are silenced/logged when mode is 'blocklist'. */
		blocklist: string[]
		/** When mode is 'allowlist': also allow callers not in your contacts? */
		allowUnknown: boolean
	}
	/** Chats whose messages go to the holding area instead of the inbox. */
	holdChats: string[]
	/** Study mode on: call rules and hold rules apply. Off: every call alerts, nothing is held. Receipt rules always apply. */
	studyMode: boolean
	/** Connect this account automatically at startup. */
	keepOnline: boolean
	notifyChats: string[]
	hidePromotions: boolean
	timers: Record<string, { since: number; minutes: number }[]>
	/** Small image (data URL) shown instead of the account's initials. Never sent to WhatsApp. */
	picture?: string
}

export interface PolicyFile {
	accounts: Record<string, AccountPolicy>
}

export const defaultPolicy = (): AccountPolicy => ({
	receiptAllowlist: [],
	calls: { mode: 'blocklist', allowlist: [], blocklist: [], allowUnknown: false },
	holdChats: [],
	studyMode: true,
	keepOnline: true,
	notifyChats: [],
	hidePromotions: true,
	timers: {}
})

/**
 * Accepts "+91 98765 43210", "919876543210", a full JID, or a group JID,
 * and returns a normalized JID.
 */
export function toJid(input: string): string {
	const s = input.trim()
	if (s.includes('@')) return jidNormalizedUser(s)
	const digits = s.replace(/[^\d]/g, '')
	if (!digits) throw new Error(`Not a phone number or JID: ${input}`)
	return `${digits}@s.whatsapp.net`
}

export function loadPolicy(): PolicyFile {
	if (!fs.existsSync(POLICY_FILE)) return { accounts: {} }
	const raw = JSON.parse(fs.readFileSync(POLICY_FILE, 'utf8')) as PolicyFile
	for (const id of Object.keys(raw.accounts ?? {})) {
		const d = defaultPolicy()
		const a = raw.accounts[id]
		raw.accounts[id] = {
			...d,
			...a,
			calls: {
				...d.calls,
				...(a.calls ?? {}),
				blocklist: a.calls?.blocklist ?? []
			}
		}
	}
	return { accounts: raw.accounts ?? {} }
}

export function savePolicy(policy: PolicyFile) {
	fs.mkdirSync(DATA_DIR, { recursive: true })
	const tmp = POLICY_FILE + '.tmp'
	fs.writeFileSync(tmp, JSON.stringify(policy, null, 2))
	fs.renameSync(tmp, POLICY_FILE)
}

/**
 * Only one program (CLI, web server, or desktop app) may use the data folder at a time:
 * two copies with the same login make WhatsApp drop one of them.
 */
export function acquireDataLock(who: string) {
	fs.mkdirSync(DATA_DIR, { recursive: true })
	const lock = path.join(DATA_DIR, '.lock')
	try {
		const { pid, who: other } = JSON.parse(fs.readFileSync(lock, 'utf8'))
		if (pid !== process.pid) {
			try {
				process.kill(pid, 0)
				throw new Error(`The ${other} is already running (pid ${pid}). Close it first.`)
			} catch (e: any) {
				if (e.code !== 'ESRCH') throw e.code === 'EPERM' ? new Error(`The ${other} is already running (pid ${pid}). Close it first.`) : e
			}
		}
	} catch (e: any) {
		if (e.code !== 'ENOENT' && !(e instanceof SyntaxError)) throw e
	}
	fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, who }))
	const release = () => {
		try {
			if (JSON.parse(fs.readFileSync(lock, 'utf8')).pid === process.pid) fs.rmSync(lock)
		} catch {}
	}
	process.on('exit', release)
	// Exit on Ctrl+C only when the program has no shutdown handler of its own; otherwise let that
	// handler save and close first (the 'exit' listener above still removes the lock).
	for (const sig of ['SIGINT', 'SIGTERM'] as const) {
		process.on(sig, () => {
			if (process.listenerCount(sig) > 1) return
			release()
			process.exit(0)
		})
	}
}
