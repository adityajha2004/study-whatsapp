import fs from 'node:fs'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import pino from 'pino'
import makeWASocket, {
	ALL_WA_PATCH_NAMES,
	WAMessageStubType,
	type BaileysEventMap,
	type AnyMessageContent,
	Browsers,
	DisconnectReason,
	downloadContentFromMessage,
	downloadMediaMessage,
	fetchLatestBaileysVersion,
	generateMessageIDV2,
	isJidGroup,
	isLidUser,
	jidNormalizedUser,
	useMultiFileAuthState,
	type Contact,
	type WACallEvent,
	type WAMessage,
	type WAMessageKey,
	type WASocket
} from 'baileys'
import { DATA_DIR, type AccountPolicy } from './policy.js'
import { EventLog, writeJsonAtomic } from './store.js'

export interface StoredMedia {
	kind: 'image' | 'video' | 'audio' | 'sticker' | 'document'
	fileName: string
	mimetype: string
	originalName?: string
	size?: number
	ptt?: boolean
	previewOnly?: boolean
}

export interface QuotedInfo {
	id: string
	senderName: string
	text: string
}

export interface StoredMessage {
	id: string
	chat: string
	sender: string
	fromMe: boolean
	pushName?: string
	text: string
	ts: number
	key: WAMessageKey
	readLocally: boolean
	/** For messages you sent: highest receipt seen from the other side. */
	status?: 'sent' | 'delivered' | 'read' | 'played'
	/** Safe to reconstruct as plain text if the original retry payload is no longer in memory. */
	retryTextOnly?: boolean
	media?: StoredMedia
	/** The cached file was deleted to stay under the media disk quota. */
	mediaRemoved?: boolean
	edited?: boolean
	editedAt?: number
	hiddenLocal?: boolean
	readDelay?: number
	readAt?: number
	isViewOnce?: boolean
	previewOnly?: boolean
	unavailable?: boolean
	unsupported?: boolean
	forwardBody?: WAMessage['message']
	business?: boolean
	deleteOnRead?: boolean
	expiresAt?: number
	revokeOnExpiry?: boolean
	isDeleted?: boolean
	deletedAt?: number
	/** Map of normalized sender JID -> emoji reaction string. */
	reactions?: Record<string, string>
	quoted?: QuotedInfo
}

// Linked devices sometimes supply a masked number as a contact name.
function realName(value?: string | null) {
	const name = value?.trim()
	return name && !/^[+\d\s().·•*…●-]+$/.test(name) ? name : undefined
}

export interface ContactInfo {
	/** Best JID to message (phone-number form when known). */
	jid: string
	lid?: string
	phone?: string
	/** Name saved in your phone's address book. */
	name?: string
	/** Name the person set for themselves. */
	notify?: string
	verifiedName?: string
	/** True if this contact appeared in synced chat history or exchanged messages. */
	hasChatHistory?: boolean
}

export interface ChatMeta {
	jid: string
	isGroup: boolean
	lastTs: number
}

export interface GroupInfo {
	jid: string
	subject: string
	participantCount: number
}

export type AccountState = 'connecting' | 'qr' | 'open' | 'closed' | 'logged-out'

export interface CallAttempt {
	callId: string
	from: string
	isVideo: boolean
	isGroup: boolean
	date: string
	allowed: boolean
	reason: string
}

/** Receipt types that tell the sender you read/played something. */
const READ_TYPES = new Set(['read', 'read-self', 'played'])
const MAX_MEDIA_BYTES = 25 * 1024 * 1024 // 25 MB safety cap per file
function quotaBytes(raw: string | undefined, fallbackMb: number, minimumMb: number): number {
	const parsed = raw === undefined ? fallbackMb : Number(raw)
	const mb = Number.isFinite(parsed) && parsed > 0 ? parsed : fallbackMb
	return Math.max(minimumMb, Math.min(mb, Number.MAX_SAFE_INTEGER / (1024 * 1024))) * 1024 * 1024
}
const DEFAULT_MEDIA_QUOTA_BYTES = quotaBytes(process.env.STUDY_WA_MEDIA_MAX_MB, 500, 10)
const DEFAULT_LOG_MAX_BYTES = quotaBytes(process.env.STUDY_WA_LOG_MAX_MB, 10, 1)

let cachedWaVersion: [number, number, number] | undefined
async function getWaVersion(): Promise<[number, number, number] | undefined> {
	if (cachedWaVersion) return cachedWaVersion
	try {
		const { version } = await fetchLatestBaileysVersion()
		cachedWaVersion = version
		return version
	} catch {
		return undefined
	}
}

/**
 * One linked WhatsApp account: its own socket, auth folder, media cache, logs and policy.
 *
 * Emits: 'status' (text), 'state' (AccountState), 'qr' (raw QR string),
 * 'message' (StoredMessage, incoming live only), 'chat-updated' (chat JID, any change),
 * 'contacts-updated', 'groups-updated', 'history',
 * 'call' (CallAttempt, allowed only), 'blocked-call' (CallAttempt), 'held' (StoredMessage),
 * 'self-read' (chat JID).
 */
export class Account extends EventEmitter {
	sock?: WASocket
	private _state: AccountState = 'closed'
	get state() {
		return this._state
	}
	set state(s: AccountState) {
		if (s === this._state) return
		this._state = s
		this.emit('state', s)
	}
	readonly log: EventLog
	readonly messages = new Map<string, StoredMessage[]>() // canonical chat JID -> messages
	readonly held = new Map<string, StoredMessage[]>()
	readonly knownContacts = new Set<string>()
	readonly chatNames = new Map<string, string>()
	/** Address-book and WhatsApp contacts, keyed by their best JID. */
	readonly contacts = new Map<string, ContactInfo>()
	/** Synced chats (even when chat message history isn't loaded). */
	readonly knownChats = new Map<string, ChatMeta>()
	/** Groups this account participates in. */
	readonly groups = new Map<string, GroupInfo>()
	private stopped = false
	private retry = 0
	private reconnectTimer?: NodeJS.Timeout
	private cachedReadReceiptsPrivacy?: string
	private lastGroupSyncAt = 0
	private sockLogger?: pino.Logger
	private readonly pendingSentMedia = new Map<string, StoredMedia>()
	private readonly retryMessages = new Map<string, { chat: string; message: NonNullable<WAMessage['message']> }>()
	private mediaPruneTimer?: NodeJS.Timeout
	private logDest?: ReturnType<typeof pino.destination>
	private logRotateTimer?: NodeJS.Timeout
	private readonly temporary = new Map<string, StoredMessage>()
	private readonly expired = new Set<string>()
	private readonly sendRules = new Map<string, { chat: string; minutes: number; deleteOnRead: boolean; readDelay: number; status?: number }>()
	private readonly groupDelivery = new Map<string, Map<string, number>>()
	private readonly attempted = new Set<string>()
	private expiryTimer?: NodeJS.Timeout
	private pendingRevokes = Promise.resolve()
	/** Timed deletions WhatsApp has not accepted yet. Rebuilt from the 'expired' and 'revoked' logs. */
	private readonly revokes = new Map<string, { chat: string; key: WAMessageKey }>()
	private readonly deleted = new Map<string, number>()
	private readonly incomingByChat = new Map<string, Promise<unknown>>()

	constructor(
		readonly id: string,
		private getPolicy: () => AccountPolicy
	) {
		super()
		this.log = new EventLog(path.join(DATA_DIR, 'accounts', id, 'logs'))
		this.restore()
	}

	private get dir() {
		return path.join(DATA_DIR, 'accounts', this.id)
	}

	get mediaDir() {
		return path.join(this.dir, 'media')
	}

	// ---------- persistence ----------

	private restore() {
		try {
			const list = JSON.parse(fs.readFileSync(path.join(this.dir, 'contacts.json'), 'utf8')) as ContactInfo[]
			for (const c of list) {
				c.name = realName(c.name)
				c.notify = realName(c.notify) || realName(c.verifiedName)
				this.contacts.set(c.jid, c)
				for (const j of [c.jid, c.lid]) if (j) this.knownContacts.add(j)
				if (c.lid && c.phone) this.lidToPn.set(c.lid, `${c.phone}@s.whatsapp.net`)
			}
		} catch {}
		try {
			const names = JSON.parse(fs.readFileSync(path.join(this.dir, 'names.json'), 'utf8')) as Record<string, string>
			for (const [j, n] of Object.entries(names)) if (realName(n)) this.chatNames.set(j, n)
		} catch {}
		try {
			const chats = JSON.parse(fs.readFileSync(path.join(this.dir, 'chats.json'), 'utf8')) as ChatMeta[]
			for (const c of chats) if (c.jid) this.knownChats.set(this.canonicalJid(c.jid), c)
		} catch {}
		try {
			const groups = JSON.parse(fs.readFileSync(path.join(this.dir, 'groups.json'), 'utf8')) as GroupInfo[]
			for (const g of groups) {
				if (!g.jid) continue
				this.groups.set(g.jid, g)
				if (g.subject) this.chatNames.set(g.jid, g.subject)
			}
		} catch {}

		for (const { chat, id, revoke } of this.log.read('expired')) {
			const key = this.canonicalJid(chat) + '|' + id
			this.expired.add(key)
			if (revoke) this.revokes.set(key, { chat, key: revoke })
		}
		for (const { chat, id } of this.log.read('revoked')) this.revokes.delete(this.canonicalJid(chat) + '|' + id)
		const reads = new Set(this.log.read<{ ids: string[] }>('local-reads').flatMap(r => r.ids ?? []))
		const released = new Set(this.log.read<{ ids: string[] }>('released').flatMap(r => r.ids ?? []))
		const load = (stream: 'messages' | 'held') => {
			for (const m of this.log.read<StoredMessage>(stream)) {
				if (!m.chat || !m.id) continue
				m.chat = this.canonicalJid(m.chat)
				// Keep the stored flag too: history imports are saved already read.
				m.readLocally = !!m.readLocally || m.fromMe || !m.key || reads.has(m.id)
				const bucket = stream === 'held' && !released.has(m.id) ? this.held : this.messages
				this.insert(bucket, m)
			}
		}
		load('messages')
		load('held')
		// Migrate the old snapshot once. Each new timed message owns one small atomic file.
		const legacy = path.join(this.dir, 'temporary.json')
		const folder = path.join(this.dir, 'temporary')
		if (fs.existsSync(legacy)) {
			for (const row of JSON.parse(fs.readFileSync(legacy, 'utf8'))) {
				const file = this.tempPath(row.m)
				if (!fs.existsSync(file)) writeJsonAtomic(file, row)
			}
			fs.unlinkSync(legacy)
		}
		for (const file of fs.existsSync(folder) ? fs.readdirSync(folder) : []) {
			if (!file.endsWith('.json')) continue
			let entry: { m: StoredMessage; held: boolean }
			try {
				entry = JSON.parse(fs.readFileSync(path.join(folder, file), 'utf8'))
				if (!entry.m?.id || !entry.m?.key || !entry.m?.chat) throw new Error('Malformed entry')
			} catch (error) {
				console.warn('Could not load a timed message', file, String(error))
				continue
			}
			const { m, held } = entry
			m.chat = this.canonicalJid(m.chat)
			m.readLocally ||= reads.has(m.id)
			const key = m.chat + '|' + m.id
			if (this.expired.has(key)) {
				fs.unlinkSync(path.join(folder, file))
				continue
			}
			this.temporary.set(key, m)
			this.insert(held && !released.has(m.id) ? this.held : this.messages, m)
		}
		for (const stream of ['edits', 'media-updates', 'hidden-local'] as const) {
			for (const row of this.log.read(stream)) {
				const m = this.findMessageById(row.id, row.chat)
				if (!m || m.chat !== this.canonicalJid(row.chat)) continue
				if (stream === 'edits') Object.assign(m, { text: row.text, edited: true, editedAt: row.editedAt, status: m.fromMe ? 'sent' : undefined })
				if (stream === 'hidden-local') m.hiddenLocal = true
				if (stream === 'media-updates') Object.assign(m, { media: row.media, text: row.text, isViewOnce: row.isViewOnce, previewOnly: false, unavailable: false, unsupported: false })
			}
		}

		// Replay outgoing receipt statuses so blue ticks survive restarts.
		const rank: Record<string, number> = { sent: 1, delivered: 2, read: 3, played: 4 }
		for (const r of this.log.read<{ chat?: string; messageId?: string; status?: string; at: string; user?: string }>('receipts')) {
			if (!r.messageId || !r.status || !(r.status in rank)) continue
			const msg = this.findMessageById(r.messageId, r.chat)
			if (!msg || !msg.fromMe || !r.chat || this.canonicalJid(r.chat) !== msg.chat) continue
			if (msg.editedAt && Date.parse(r.at) < msg.editedAt) continue
			if (isJidGroup(msg.chat)) {
				if (r.user) this.groupStatus(msg.key, r.user, rank[r.status] + 1)
				continue
			}
			if (msg.deleteOnRead && rank[r.status] >= 3) msg.readAt ??= Date.parse(r.at) || Date.now()
			if (rank[r.status] > rank[msg.status ?? 'sent']) {
				msg.status = r.status as StoredMessage['status']
			}
		}

		// Replay anti-delete markers.
		for (const d of this.log.read<{ chat?: string; messageId?: string; deletedAt?: number }>('deletes')) {
			if (!d.messageId) continue
			if (d.chat) this.deleted.set(this.canonicalJid(d.chat) + '|' + d.messageId, d.deletedAt ?? Date.now())
			const msg = this.findMessageById(d.messageId, d.chat)
			if (msg && (!d.chat || msg.chat === this.canonicalJid(d.chat))) {
				msg.isDeleted = true
				msg.deletedAt = d.deletedAt ?? Date.now()
			}
		}

		// Replay emoji reactions.
		for (const r of this.log.read<{ chat?: string; messageId?: string; sender?: string; emoji?: string }>('reactions')) {
			if (!r.messageId || !r.sender) continue
			const msg = this.findMessageById(r.messageId, r.chat)
			if (!msg) continue
			msg.reactions ??= {}
			if (r.emoji) msg.reactions[r.sender] = r.emoji
			else delete msg.reactions[r.sender]
		}

		// Replay media evicted by the disk quota, so those messages don't point at missing files.
		const evicted = new Set(this.log.read<{ fileNames?: string[] }>('media-evicted').flatMap(r => r.fileNames ?? []))
		if (evicted.size) this.markMediaRemoved(evicted)
		this.scheduleExpiry()
	}

	/** Merge contacts from history sync, settings sync or live updates. */
	upsertContacts(list: Partial<Contact>[], markChatHistory = false) {
		let changed = false
		for (const c of list) {
			if (!c.id) continue
			const id = jidNormalizedUser(c.id)
			if (isJidGroup(id) || id.endsWith('@broadcast') || id.endsWith('@newsletter')) continue
			const lid = c.lid ? jidNormalizedUser(c.lid) : isLidUser(id) ? id : undefined
			const pnJid = c.phoneNumber ? jidNormalizedUser(c.phoneNumber) : id.endsWith('@s.whatsapp.net') ? id : lid && this.lidToPn.get(lid)
			if (lid && pnJid && this.mapIdentity(lid, pnJid, false)) changed = true
			const key = pnJid ?? id
			const prev = this.contacts.get(key)
			const next: ContactInfo = {
				jid: key,
				lid: lid ?? prev?.lid,
				phone: pnJid?.split('@')[0] ?? prev?.phone,
				name: c.name === '' || c.name === null ? undefined : realName(c.name) || prev?.name,
				notify: realName(c.notify) || realName(c.verifiedName) || realName(c.username) || prev?.notify,
				verifiedName: c.verifiedName || prev?.verifiedName,
				hasChatHistory: markChatHistory || prev?.hasChatHistory || undefined
			}
			if (JSON.stringify(prev) === JSON.stringify(next)) continue
			this.contacts.set(key, next)
			changed = true
			for (const j of [key, lid]) if (j) this.knownContacts.add(j)
			for (const j of [key, lid]) {
				if (!j) continue
				if (!next.name && prev?.name) this.chatNames.delete(j)
				if (next.name) this.setName(j, next.name)
				else if (next.notify && !this.chatNames.has(j)) this.setName(j, next.notify)
			}
		}
		if (changed) {
			this.saveSoon()
			this.emit('contacts-updated')
		}
	}

	/** Manual address-book resync (never called automatically on reconnect to minimize ban risk). */
	async syncContacts() {
		if (!this.sock || this.state !== 'open') throw new Error(`${this.id} is not connected.`)
		const before = this.contacts.size
		await this.sock.resyncAppState(ALL_WA_PATCH_NAMES, false)
		return { before, after: this.contacts.size }
	}

	/** Fetch all groups where this account is a participant (rate-limited to avoid ban risk). */
	async syncGroups(force = false) {
		if (!this.sock || this.state !== 'open') throw new Error(`${this.id} is not connected.`)
		const now = Date.now()
		if (!force && now - this.lastGroupSyncAt < 60_000) {
			return { before: this.groups.size, after: this.groups.size }
		}
		this.lastGroupSyncAt = now
		const before = this.groups.size
		const all = await this.sock.groupFetchAllParticipating()
		this.groups.clear()
		for (const g of Object.values(all)) {
			const jid = jidNormalizedUser(g.id)
			const info: GroupInfo = {
				jid,
				subject: g.subject || jid.split('@')[0],
				participantCount: g.participants?.length ?? 0
			}
			this.groups.set(jid, info)
			this.setName(jid, info.subject)
			this.touchChat(jid, true, this.knownChats.get(jid)?.lastTs ?? 0)
		}
		this.saveSoon()
		this.emit('groups-updated')
		this.emit('chat-updated', '')
		return { before, after: this.groups.size }
	}

	private touchChat(rawJid: string, isGroup: boolean, ts = 0) {
		const jid = this.canonicalJid(rawJid)
		if (jid === 'status@broadcast' || jid.endsWith('@broadcast') || jid.endsWith('@newsletter')) return
		const prev = this.knownChats.get(jid)
		const nextTs = Math.max(prev?.lastTs ?? 0, ts)
		if (!prev || prev.lastTs !== nextTs) {
			this.knownChats.set(jid, { jid, isGroup, lastTs: nextTs })
			this.saveSoon()
		}
	}

	private findMessageById(id: string, hintChat?: string | null): StoredMessage | undefined {
		if (hintChat) {
			const canon = this.canonicalJid(hintChat)
			for (const bucket of [this.messages, this.held]) {
				const found = bucket.get(canon)?.find(m => m.id === id) ?? bucket.get(hintChat)?.find(m => m.id === id)
				if (found) return found
			}
		}
		for (const bucket of [this.messages, this.held]) {
			for (const list of bucket.values()) {
				const found = list.find(m => m.id === id)
				if (found) return found
			}
		}
		return undefined
	}

	/** Insert unless already present (reconnects can replay messages). Returns false for duplicates. */
	private insert(bucket: Map<string, StoredMessage[]>, m: StoredMessage) {
		const list = bucket.get(m.chat) ?? []
		if (list.some(x => x.id === m.id) || (bucket === this.messages ? this.held : this.messages).get(m.chat)?.some(x => x.id === m.id))
			return false
		list.push(m)
		if (list.length > 1 && list[list.length - 2].ts > m.ts) list.sort((a, b) => a.ts - b.ts)
		bucket.set(m.chat, list)
		// Only bump chat recency for visible inbox messages; held messages stay completely silent.
		if (bucket === this.messages) this.touchChat(m.chat, !!isJidGroup(m.chat), m.ts)
		return true
	}

	private saveTimer?: NodeJS.Timeout
	setName(jid: string, name: string) {
		if (!name || (!isJidGroup(jid) && !realName(name)) || this.chatNames.get(jid) === name) return
		this.chatNames.set(jid, name)
		this.saveSoon()
	}

	private saveNow() {
		clearTimeout(this.saveTimer)
		this.saveTimer = undefined
		writeJsonAtomic(path.join(this.dir, 'names.json'), Object.fromEntries(this.chatNames))
		writeJsonAtomic(path.join(this.dir, 'contacts.json'), [...this.contacts.values()])
		writeJsonAtomic(path.join(this.dir, 'chats.json'), [...this.knownChats.values()])
		writeJsonAtomic(path.join(this.dir, 'groups.json'), [...this.groups.values()])
	}

	private saveSoon() {
		clearTimeout(this.saveTimer)
		this.saveTimer = setTimeout(() => this.saveNow(), 1500)
	}

	get policy() {
		return this.getPolicy()
	}

	private bindOwner(user: string) {
		const file = path.join(this.dir, 'owner.json')
		const id = jidNormalizedUser(user)
		if (fs.existsSync(file)) {
			if (JSON.parse(fs.readFileSync(file, 'utf8')) !== id)
				throw new Error('This profile belongs to another number. Add a new account with a different name.')
		} else writeJsonAtomic(file, id)
	}

	async connect(force = false) {
		if (!force && (this.state === 'connecting' || this.state === 'open' || this.state === 'qr')) return
		clearTimeout(this.reconnectTimer)
		this.reconnectTimer = undefined
		if (this.sock) {
			try {
				this.sock.end(undefined)
			} catch {}
			this.sock = undefined
		}

		this.stopped = false
		this.cachedReadReceiptsPrivacy = undefined
		this.scheduleExpiry()
		this.state = 'connecting'

		let auth: Awaited<ReturnType<typeof useMultiFileAuthState>>
		let sock: WASocket
		try {
			auth = await useMultiFileAuthState(path.join(this.dir, 'auth'))
			if (auth.state.creds.me?.id) this.bindOwner(auth.state.creds.me.id)
			else if (!fs.existsSync(path.join(this.dir, 'owner.json')) && (this.messages.size || this.contacts.size || this.held.size || this.revokes.size))
				throw new Error('This older unlinked profile has no verified owner. Use a new account name to link safely.')
			// One log file handle per account, reused across reconnects: opening a new one on every
			// connect leaked the old handle, which kept writing into the rotated baileys.log.1. (It isn't
			// closed either: an old socket may still log after end(), and pino throws on a closed stream.)
			if (!this.logDest) {
				this.rotateLogIfLarge()
				this.logDest = pino.destination({ dest: path.join(this.dir, 'baileys.log'), mkdir: true, sync: false })
				this.sockLogger = pino({ level: process.env.LOG_LEVEL ?? 'info' }, this.logDest)
			} else if (this.rotateLogIfLarge()) {
				this.logDest.reopen()
			}
			const logger = this.sockLogger!
			// Rotation also has to happen while a connection stays up for weeks, not only on connect.
			if (!this.logRotateTimer) {
				this.logRotateTimer = setInterval(() => {
					if (this.rotateLogIfLarge()) this.logDest?.reopen()
				}, 10 * 60_000)
				this.logRotateTimer.unref()
			}

			const version = await getWaVersion()
			// Removed or shut down while this was starting: don't open a socket nobody will close.
			if (this.stopped) return
			sock = makeWASocket({
				auth: auth.state,
				logger,
				...(version ? { version } : {}),
				// Standard Chrome-on-Windows browser fingerprint to reduce device_removed risk.
				browser: Browsers.windows('Chrome'),
				// Do not announce "online" just because the client connected.
				markOnlineOnConnect: false,
				syncFullHistory: false,
				// Helps Baileys handle Signal decryption retries (Bad MAC) cleanly.
				getMessage: async key => this.lookupMessageForRetry(key)
			})
		} catch (e) {
			// Don't stay 'connecting' forever: that state makes later connect()/addAccount calls no-ops.
			this.state = 'closed'
			throw e
		}
		const { state, saveCreds } = auth
		this.sock = sock
		this.installReceiptGate(sock)

		let checkedId: string | undefined
		const ownerMatches = () => {
			if (this.sock !== sock) return false
			try {
				if (!sock.user?.id) throw new Error('Missing account identity. Please link again.')
				if (checkedId !== sock.user.id) this.bindOwner(sock.user.id)
				checkedId = sock.user.id
				return true
			} catch (error) {
				this.stopped = true
				this.sock = undefined
				this.state = 'logged-out'
				this.emit('status', 'Account check failed: ' + error)
				void sock.logout().catch(() => sock.end(undefined))
				return false
			}
		}
		sock.ev.on('creds.update', () => {
			if (this.sock === sock && (!sock.user?.id || ownerMatches())) void saveCreds().catch(e => this.emit('status', 'Saving credentials failed. ' + e))
		})

		sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
			// Ignore events from a superseded socket instance.
			if (this.sock !== sock) return
			if (qr) {
				this.state = 'qr'
				this.emit('status', `scan this QR in WhatsApp > Linked devices > Link a device`)
				this.emit('qr', qr)
			}
			if (connection === 'open') {
				if (!ownerMatches()) return
				linkedAt = Math.floor(Date.now() / 1000)
				this.state = 'open'
				this.attempted.clear()
				this.scheduleExpiry()
				this.retry = 0
				this.emit('status', `connected as ${sock.user?.id}`)
				// First time connected with no groups cached yet: fetch participating groups once.
				if (this.groups.size === 0) {
					setTimeout(() => {
						if (this.sock === sock && this.state === 'open') {
							this.syncGroups(false).catch(() => {})
						}
					}, 4000)
				}
			}
			if (connection === 'close') {
				const code = (lastDisconnect?.error as any)?.output?.statusCode
				if (!state.creds.me && !this.stopped) {
					this.state = 'closed'
					this.stopped = true
					this.emit('status', `QR code expired before this account was linked. Click Link to generate a fresh QR.`)
					return
				}
				if (code === DisconnectReason.loggedOut) {
					this.state = 'logged-out'
					this.stopped = true
					fs.rmSync(path.join(this.dir, 'auth'), { recursive: true, force: true })
					const why =
						(lastDisconnect?.error as any)?.data?.tag === 'conflict' || String(lastDisconnect?.error).includes('conflict')
							? 'the device was removed from WhatsApp > Linked devices (by the phone or by WhatsApp)'
							: 'WhatsApp ended the session'
					this.emit('status', `unlinked: ${why}. Click Link to reconnect with a fresh QR.`)
					return
				}
				this.state = 'closed'
				if (this.stopped) return
				const delay = Math.min(60_000, 2000 * 2 ** Math.min(this.retry++, 5))
				this.emit('status', `disconnected (${code ?? 'unknown'}), reconnecting in ${Math.round(delay / 1000)}s`)
				clearTimeout(this.reconnectTimer)
				this.reconnectTimer = setTimeout(() => {
					this.reconnectTimer = undefined
					if (!this.stopped) this.connect(true).catch(e => this.emit('status', `reconnect failed: ${e}`))
				}, delay)
			}
		})

		sock.ev.on('contacts.upsert', contacts => ownerMatches() && this.upsertContacts(contacts))
		sock.ev.on('contacts.update', contacts => ownerMatches() && this.upsertContacts(contacts))

		// Sent right after linking: sync contacts with chat history & participating groups.
		sock.ev.on('lid-mapping.update', ({ lid, pn }) => ownerMatches() && this.mapIdentity(jidNormalizedUser(lid), jidNormalizedUser(pn)))
		let linkedAt = Math.floor(Date.now() / 1000)
		sock.ev.on('messaging-history.set', batch => {
			if (!ownerMatches()) return
			void this.importHistory(batch, linkedAt).catch(e => this.emit('status', 'History sync failed: ' + e))
		})

		sock.ev.on('chats.upsert', chats => {
			if (!ownerMatches()) return
			for (const c of chats) {
				if (!c.id) continue
				const jid = this.canonicalJid(c.id)
				if (c.name) this.setName(jid, c.name)
				this.touchChat(jid, !!isJidGroup(jid), Number(c.conversationTimestamp ?? 0))
			}
		})

		sock.ev.on('groups.upsert', groups => {
			if (!ownerMatches()) return
			for (const g of groups) {
				const jid = jidNormalizedUser(g.id)
				this.groups.set(jid, { jid, subject: g.subject || jid.split('@')[0], participantCount: g.participants?.length ?? 0 })
				this.setName(jid, g.subject)
				this.touchChat(jid, true, this.knownChats.get(jid)?.lastTs ?? 0)
			}
			this.saveSoon()
			this.emit('groups-updated')
		})

		sock.ev.on('groups.update', updates => {
			if (!ownerMatches()) return
			for (const g of updates) {
				if (!g.id) continue
				const jid = jidNormalizedUser(g.id)
				const prev = this.groups.get(jid)
				const subject = g.subject ?? prev?.subject ?? jid.split('@')[0]
				this.groups.set(jid, { jid, subject, participantCount: prev?.participantCount ?? 0 })
				if (g.subject) this.setName(jid, g.subject)
			}
			this.saveSoon()
			this.emit('groups-updated')
		})

		sock.ev.on('messages.upsert', ({ messages, type }) => {
			if (!ownerMatches()) return
			for (const m of messages) {
				void this.queueMessage(m, type === 'notify').catch(e => this.emit('status', `message failed: ${e}`))
			}
		})

		// Incoming receipts for messages you sent (1:1): status 3 delivered, 4 read, 5 played.
		sock.ev.on('messages.update', updates => {
			if (!ownerMatches()) return
			for (const { key, update } of updates) {
				if (update.messageStubType === WAMessageStubType.REVOKE && key.id && key.remoteJid) {
					this.markDeleted(key.remoteJid, key.id)
					continue
				}
				const edited = update.message?.editedMessage?.message
				if (edited) this.applyEdit(key, messageText({ key, message: edited }))
				const content = update.message && unwrapMessage(update.message)
				if (update.messageStubType === WAMessageStubType.VIEWED_ONCE || (content && !edited && (content.isViewOnce || content.inner.placeholderMessage || extractMediaSpec(content.inner))))
					void this.queueMessage({ key, ...update }, false).catch(e => this.emit('status', String(e)))
				if (!key.fromMe || update.status == null || update.status < 2 || isJidGroup(key.remoteJid ?? '')) continue
				if (key.remoteJidAlt && key.remoteJid) void this.identities(key.remoteJid, key.remoteJidAlt)
				this.setStatus(key, update.status)
				if (update.status < 3) continue
				const statusName = ({ 3: 'delivered', 4: 'read', 5: 'played' } as Record<number, string>)[update.status] ?? String(update.status)
				this.log.append('receipts', {
					chat: key.remoteJid ? this.canonicalJid(key.remoteJid) : key.remoteJid,
					messageId: key.id,
					status: statusName
				})
			}
		})

		sock.ev.on('message-receipt.update', async receipts => {
			if (!ownerMatches()) return
			for (const { key, receipt } of receipts) {
				if (this.isMe(receipt.userJid)) {
					if (!key.fromMe && receipt.readTimestamp) {
						const chat = key.remoteJid ? this.canonicalJid(key.remoteJid) : ''
						this.log.append('self-reads', { chat, messageId: key.id })
						this.emit('self-read', chat)
					}
					continue
				}
				this.recordReceipt(key, receipt)
			}
		})

		sock.ev.on('call', calls => {
			if (!ownerMatches()) return
			for (const c of calls) void this.onCall(c)
		})
	}

	private async importHistory({ chats, contacts, messages, lidPnMappings }: BaileysEventMap['messaging-history.set'], linkedAt: number) {
		for (const m of lidPnMappings ?? []) {
			if (m.lid && m.pn) this.mapIdentity(jidNormalizedUser(m.lid), jidNormalizedUser(m.pn), false)
		}
		this.upsertContacts(contacts)

		const historyContacts: Partial<Contact>[] = []
		for (const c of chats) {
			if (!c.id) continue
			const jid = this.canonicalJid(c.id)
			if (jid === 'status@broadcast' || jid.endsWith('@broadcast') || jid.endsWith('@newsletter')) continue
			const isGroup = !!isJidGroup(jid)
			const ts = Number(c.conversationTimestamp ?? 0)
			if (c.name) this.setName(jid, c.name)
			this.touchChat(jid, isGroup, ts)
			if (isGroup) {
				if (!this.groups.has(jid)) {
					this.groups.set(jid, { jid, subject: c.name || jid.split('@')[0], participantCount: 0 })
				}
			} else {
				historyContacts.push({ id: jid, name: this.contacts.get(jid)?.name ?? realName(c.name) })
			}
		}
		if (historyContacts.length) this.upsertContacts(historyContacts, true)

		// Baileys delivers newest first. Process originals before their revokes and reactions.
		const recent = messages.filter(m => Number(m.messageTimestamp) >= linkedAt - 3600)
			.reverse().sort((a, b) => Number(a.messageTimestamp) - Number(b.messageTimestamp))
		const unread = new Map(chats.filter(c => c.id).map(c => [this.canonicalJid(c.id!), c.unreadCount ?? 0]))
		const unreadIds = new Set<WAMessage>()
		for (let i = recent.length - 1; i >= 0; i--) {
			const m = recent[i]
			if (m.key.fromMe || !m.key.remoteJid || !m.message || m.message.protocolMessage || m.message.reactionMessage) continue
			const jid = this.canonicalJid(m.key.remoteJid)
			const n = unread.get(jid) ?? 0
			if (n > 0) {
				unreadIds.add(m)
				unread.set(jid, n - 1)
			}
		}
		let imported = 0
		for (const m of recent) {
			try {
				if (await this.queueMessage(m, false, true, unreadIds.has(m))) imported++
			} catch (e) {
				this.emit('status', 'History message failed: ' + e)
			}
		}
		this.saveSoon()
		this.emit('history', { chats: chats.length, contacts: this.contacts.size, groups: this.groups.size, messages: imported })
		this.emit('chat-updated', '')
	}

	private markDeleted(raw: string, id: string) {
		const chat = this.canonicalJid(raw)
		const key = chat + '|' + id
		if (this.deleted.has(key)) return
		const deletedAt = Date.now()
		this.deleted.set(key, deletedAt)
		this.log.append('deletes', { chat, messageId: id, deletedAt })
		const target = this.messages.get(chat)?.find(m => m.id === id) ?? this.held.get(chat)?.find(m => m.id === id)
		if (target) {
			target.isDeleted = true
			target.deletedAt = deletedAt
			this.retryMessages.delete(id)
			if (target.fromMe && this.temporary.has(key)) {
				target.expiresAt = deletedAt
				this.scheduleExpiry()
			}
			this.emit('chat-updated', chat)
		}
	}

	private recordReceipt(key: WAMessageKey, receipt: NonNullable<WAMessage['userReceipt']>[number]) {
		if (!key.fromMe || !key.remoteJid || !key.id || !receipt.userJid || this.isMe(receipt.userJid)) return
		const chat = this.canonicalJid(key.remoteJid)
		const status = receipt.playedTimestamp ? 5 : receipt.readTimestamp ? 4 : receipt.receiptTimestamp ? 3 : 0
		if (!status) return
		if (!isJidGroup(chat)) this.setStatus(key, status)
		else this.groupStatus(key, receipt.userJid, status)
		this.log.append('receipts', { chat, messageId: key.id, user: receipt.userJid,
			status: status === 5 ? 'played' : status === 4 ? 'read' : 'delivered' })
	}

	private groupStatus(key: WAMessageKey, sender: string, status: number) {
		const chat = key.remoteJid!
		const count = this.groups.get(chat)?.participantCount ?? 0
		const k = chat + '|' + key.id
		const members = this.groupDelivery.get(k) ?? new Map<string, number>()
		const member = this.canonicalJid(sender)
		members.set(member, Math.max(status, members.get(member) ?? 0))
		this.groupDelivery.set(k, members)
		if (this.groupDelivery.size > 250) this.groupDelivery.delete(this.groupDelivery.keys().next().value!)
		if (count > 1 && members.size === count - 1) this.setStatus(key, Math.min(...members.values()))
	}

	async groupReads(raw: string, id: string) {
		const chat = this.canonicalJid(raw)
		const msg = this.messages.get(chat)?.find(m => m.id === id)
		if (!isJidGroup(chat) || !msg?.fromMe || !this.visible(msg)) throw new Error('Select your own group message.')
		if (!this.sock || this.state !== 'open') throw new Error('Connect to load group members.')
		const { participants } = await this.sock.groupMetadata(chat)
		const readers = new Set<string>()
		for (const r of this.log.read('receipts')) {
			if ((!msg.editedAt || Date.parse(r.at) >= msg.editedAt) && r.chat === chat && r.messageId === id && r.user && (r.status === 'read' || r.status === 'played'))
				readers.add(this.canonicalJid(r.user))
		}
		const read: string[] = [], waiting: string[] = []
		for (const p of participants) {
			const ids = [p.id, p.phoneNumber, p.lid].filter((j): j is string => !!j).map(j => jidNormalizedUser(j))
			if (ids.some(j => this.isMe(j) || this.isMe(this.canonicalJid(j)))) continue
			const label = ids.map(j => this.contacts.get(this.canonicalJid(j))).find(c => c?.name || c?.notify)
			const name = label?.name || label?.notify || p.name || p.notify || this.displayName(p.phoneNumber || p.id)
			const seen = ids.some(j => readers.has(j) || readers.has(this.canonicalJid(j)) || readers.has(this.contacts.get(j)?.lid ?? ''))
			;(seen ? read : waiting).push(name)
		}
		return { read: read.sort(), waiting: waiting.sort() }
	}

	private setStatus(key: WAMessageKey, status: number) {
		if (!key.id || !key.fromMe || !key.remoteJid) return
		const chat = this.canonicalJid(key.remoteJid)
		const pendingRule = this.sendRules.get(key.id)
		const existing = this.findMessageById(key.id, chat)
		const targetChat = existing?.fromMe ? existing.chat : pendingRule?.chat
		if (targetChat && this.canonicalJid(targetChat) !== chat && !isJidGroup(chat) && !isJidGroup(targetChat)) {
			// Resolve only verified socket mappings. Never merge contacts on a message ID alone.
			void this.identities(chat).then(ids => {
				if (ids.has(targetChat) && this.canonicalJid(targetChat) === this.canonicalJid(chat)) this.setStatus(key, status)
			}).catch(() => {})
			return
		}
		const names = ['sent', 'sent', 'sent', 'delivered', 'read', 'played'] as const
		const m = existing
		if (!m && pendingRule && this.canonicalJid(pendingRule.chat) === chat)
			pendingRule.status = Math.max(status, pendingRule.status ?? 0)
		if (!m?.fromMe || m.chat !== chat) return
		const next = names[Math.min(status, 5)]
		if (names.indexOf(next) > names.indexOf(m.status ?? 'sent') || !m.status) {
			m.status = next
			if (m.deleteOnRead && status >= 4 && !m.readAt) {
				m.readAt = Date.now()
				if (this.temporary.has(m.chat + '|' + m.id)) {
					this.saveTemporary(m)
					this.scheduleExpiry()
				}
			}
			this.emit('chat-updated', m.chat)
		}
	}

	async disconnect() {
		this.stopped = true
		clearTimeout(this.expiryTimer)
		clearTimeout(this.reconnectTimer)
		this.reconnectTimer = undefined
		clearTimeout(this.mediaPruneTimer)
		this.mediaPruneTimer = undefined
		this.saveNow()
		try {
			this.sock?.end(undefined)
		} catch {}
		this.sock = undefined
		this.state = 'closed'
		clearInterval(this.logRotateTimer)
		this.logRotateTimer = undefined
	}

	/** Unlink this PC and delete its login keys. While offline only the keys go: the phone can't be told. */
	async logout() {
		if (this.state === 'open') {
			if (this.sock?.user?.id) this.bindOwner(this.sock.user.id)
			await this.sock!.logout()
		}
		else this.emit('status', 'WhatsApp is not connected. Also remove this PC in WhatsApp > Linked devices on your phone.')
		await this.disconnect()
		// disconnect() drops the socket, so its 'close' handler can't be relied on to do this.
		fs.rmSync(path.join(this.dir, 'auth'), { recursive: true, force: true, maxRetries: 5 })
		this.state = 'logged-out'
	}

	/** Rotate baileys.log -> baileys.log.1 when it grows past the cap so logs stay bounded. */
	rotateLogIfLarge(maxBytes = DEFAULT_LOG_MAX_BYTES): boolean {
		if (!Number.isFinite(maxBytes) || maxBytes < 0) return false
		const logFile = path.join(this.dir, 'baileys.log')
		try {
			const stat = fs.statSync(logFile)
			if (stat.size <= maxBytes) return false
			fs.renameSync(logFile, `${logFile}.1`)
			return true
		} catch {
			return false
		}
	}

	/** Keep exact outgoing content available for Baileys Signal decryption retries. */
	private rememberRetryMessage(m: WAMessage) {
		if (!m.key.fromMe || !m.key.id || !m.key.remoteJid || !m.message) return
		const key = this.canonicalJid(m.key.remoteJid) + '|' + m.key.id
		if (this.expired.has(key) || this.deleted.has(key)) return
		this.retryMessages.delete(m.key.id)
		this.retryMessages.set(m.key.id, { chat: this.canonicalJid(m.key.remoteJid), message: m.message })
		if (this.retryMessages.size > 1000) this.retryMessages.delete(this.retryMessages.keys().next().value!)
	}

	/** Return original content, or a persisted fallback only for plain outgoing text. */
	lookupMessageForRetry(key: WAMessageKey) {
		if (!key.id) return undefined
		if (key.remoteJid) {
			const id = this.canonicalJid(key.remoteJid) + '|' + key.id
			if (this.expired.has(id) || this.deleted.has(id)) return undefined
		}
		const cached = this.retryMessages.get(key.id)
		if (cached && (!key.remoteJid || cached.chat === this.canonicalJid(key.remoteJid))) return cached.message
		// The fallback search spans every chat, so only answer for the chat the retry came from.
		if (!key.remoteJid) return undefined
		const m = this.findMessageById(key.id, key.remoteJid)
		return m?.fromMe && !m.isDeleted && m.retryTextOnly && m.chat === this.canonicalJid(key.remoteJid) ? { conversation: m.text } : undefined
	}

	/** Evict oldest cached media files when media/ exceeds the per-account disk quota. */
	async pruneMediaCache(maxBytes = DEFAULT_MEDIA_QUOTA_BYTES): Promise<number> {
		if (!Number.isFinite(maxBytes) || maxBytes < 0) return 0
		try {
			const names = await fs.promises.readdir(this.mediaDir)
			const entries = await Promise.all(
				names.map(async name => {
					const full = path.join(this.mediaDir, name)
					const st = await fs.promises.stat(full).catch(() => null)
					return st?.isFile() ? { full, size: st.size, mtimeMs: st.mtimeMs } : null
				})
			)
			const files = entries.filter((e): e is NonNullable<typeof e> => e !== null)
			let total = files.reduce((sum, f) => sum + f.size, 0)
			if (total <= maxBytes) return 0

			// Prefer received one-time and deleted media, while still enforcing the account limit.
			const users = new Map<string, StoredMessage[]>()
			for (const bucket of [this.messages, this.held]) {
				for (const list of bucket.values()) {
					for (const m of list) {
						if (!m.media) continue
						const arr = users.get(m.media.fileName) ?? []
						arr.push(m)
						users.set(m.media.fileName, arr)
					}
				}
			}
			const keepLast = (file: string) => Number(users.get(path.basename(file))?.some(m => !m.fromMe && (m.isDeleted || m.isViewOnce)) ?? false)
			const evictable = files.sort((a, b) => keepLast(a.full) - keepLast(b.full) || a.mtimeMs - b.mtimeMs)

			let removed = 0
			const evictedNames: string[] = []
			for (const f of evictable) {
				if (total <= maxBytes) break
				const ok = await fs.promises.rm(f.full, { force: true }).then(
					() => true,
					() => false
				)
				// A file that couldn't be deleted (e.g. still being streamed) frees nothing.
				if (!ok) continue
				total -= f.size
				removed++
				evictedNames.push(path.basename(f.full))
			}
			if (evictedNames.length) {
				// Point the affected messages away from the missing files, and remember it across restarts.
				this.log.append('media-evicted', { fileNames: evictedNames })
				const chats = this.markMediaRemoved(new Set(evictedNames))
				for (const c of chats) this.emit('chat-updated', c)
			}
			return removed
		} catch {
			return 0
		}
	}

	/** Drop media references to evicted files; returns the chats that changed. */
	private markMediaRemoved(fileNames: Set<string>): Set<string> {
		const chats = new Set<string>()
		for (const bucket of [this.messages, this.held]) {
			for (const list of bucket.values()) {
				for (const m of list) {
					if (!m.media || !fileNames.has(m.media.fileName)) continue
					delete m.media
					m.mediaRemoved = true
					chats.add(m.chat)
				}
			}
		}
		return chats
	}

	private scheduleMediaPrune() {
		clearTimeout(this.mediaPruneTimer)
		this.mediaPruneTimer = setTimeout(() => {
			this.mediaPruneTimer = undefined
			void this.pruneMediaCache()
		}, 10_000)
		this.mediaPruneTimer.unref()
	}

	// ---------- identity helpers ----------

	private readonly lidToPn = new Map<string, string>()

	/** Returns true when the mapping is new. */
	private mapIdentity(lid: string, pn: string, refresh = true) {
		if (!isLidUser(lid) || !pn.endsWith('@s.whatsapp.net') || this.lidToPn.get(lid) === pn) return false
		this.lidToPn.set(lid, pn)
		const prefix = lid + '|'
		for (const key of this.expired) if (key.startsWith(prefix)) this.expired.add(pn + key.slice(lid.length))
		for (const [key, time] of this.deleted) if (key.startsWith(prefix)) this.deleted.set(pn + key.slice(lid.length), time)
		const old = this.contacts.get(lid)
		const known = this.contacts.get(pn)
		this.contacts.delete(lid)
		this.contacts.set(pn, { ...old, ...known, name: known?.name || old?.name, jid: pn, lid, phone: pn.split('@')[0] })
		if (this.knownContacts.has(lid)) this.knownContacts.add(pn)
		const name = this.chatNames.get(lid)
		if (name && !this.chatNames.has(pn)) this.setName(pn, name)
		const meta = this.knownChats.get(lid)
		this.knownChats.delete(lid)
		if (meta) this.touchChat(pn, false, meta.lastTs)
		for (const bucket of [this.messages, this.held]) {
			const list = bucket.get(lid)
			if (!list) continue
			bucket.delete(lid)
			for (const m of list) {
				if (this.temporary.delete(lid + '|' + m.id)) this.temporary.set(pn + '|' + m.id, m)
				m.chat = pn
				this.insert(bucket, m)
			}
		}
		this.saveSoon()
		if (refresh) this.emit('contacts-updated')
		return true
	}

	/** Map LID -> PN JID when known, always normalizing device suffixes. */
	canonicalJid(jid: string): string {
		const n = jidNormalizedUser(jid)
		if (isLidUser(n)) return this.lidToPn.get(n) ?? n
		return n
	}

	isMe(jid?: string | null): boolean {
		if (!jid || !this.sock?.user) return false
		const n = jidNormalizedUser(jid)
		return n === jidNormalizedUser(this.sock.user.id) || (!!this.sock.user.lid && n === jidNormalizedUser(this.sock.user.lid))
	}

	phoneOf(jid: string): string | undefined {
		const pn = isLidUser(jid) ? this.lidToPn.get(jid) : jid.endsWith('@s.whatsapp.net') ? jid : undefined
		return pn?.split('@')[0]
	}

	/** All JIDs (PN and LID forms) we can associate with a user, for policy matching. */
	async identities(...jids: (string | null | undefined)[]): Promise<Set<string>> {
		const out = new Set<string>()
		const given = jids.filter((j): j is string => !!j).map(j => jidNormalizedUser(j))
		const lid = given.find(j => isLidUser(j))
		const pnGiven = given.find(j => j.endsWith('@s.whatsapp.net'))
		if (lid && pnGiven) this.mapIdentity(lid, pnGiven)
		for (const j of jids) {
			if (!j) continue
			const n = jidNormalizedUser(j)
			out.add(n)
			if (isLidUser(n)) {
				const cached = this.lidToPn.get(n)
				if (cached) {
					out.add(cached)
				} else {
					const pn = await this.sock?.signalRepository.lidMapping.getPNForLID(n).catch(() => null)
					if (pn) {
						const norm = jidNormalizedUser(pn)
						out.add(norm)
						this.mapIdentity(n, norm)
					}
				}
			} else if (n.endsWith('@s.whatsapp.net')) {
				const lidMapped = this.contacts.get(n)?.lid ?? await this.sock?.signalRepository.lidMapping.getLIDForPN(n, { useUSync: false }).catch(() => null)
				if (lidMapped) {
					const norm = jidNormalizedUser(lidMapped)
					out.add(norm)
					this.mapIdentity(norm, n)
				}
			}
		}
		return out
	}

	private matches(ids: Set<string>, list: string[]) {
		return list.some(j => ids.has(j))
	}

	displayName(jid: string) {
		const canon = this.canonicalJid(jid)
		const pn = this.phoneOf(canon)
		return (
			this.contacts.get(canon)?.name ??
			this.contacts.get(canon)?.notify ??
			this.chatNames.get(canon) ??
			this.chatNames.get(jid) ??
			(pn && this.chatNames.get(`${pn}@s.whatsapp.net`)) ??
			this.groups.get(canon)?.subject ??
			pn ??
			canon.split('@')[0]
		)
	}

	// ---------- receipt gate ----------

	async receiptAllowed(key: WAMessageKey): Promise<boolean> {
		const allow = this.policy.receiptAllowlist
		if (key.remoteJid && isJidGroup(key.remoteJid)) return allow.includes(jidNormalizedUser(key.remoteJid))
		const ids = await this.identities(key.remoteJid, key.remoteJidAlt)
		return this.matches(ids, allow)
	}

	private installReceiptGate(sock: WASocket) {
		const origSendReceipts = sock.sendReceipts.bind(sock)
		const origSendReceipt = sock.sendReceipt.bind(sock)

		const filter = async (keys: WAMessageKey[]) => {
			const allowed: WAMessageKey[] = []
			for (const k of keys) {
				const ok = await this.receiptAllowed(k)
				this.log.append('sent-receipts', { chat: k.remoteJid, messageId: k.id, sent: ok })
				if (ok) allowed.push(k)
			}
			return allowed
		}

		sock.sendReceipts = async (keys, type) => {
			if (!READ_TYPES.has(type as string)) return origSendReceipts(keys, type)
			const allowed = await filter(keys)
			if (allowed.length) await origSendReceipts(allowed, type)
		}
		sock.readMessages = async keys => {
			const allowed = await filter(keys)
			if (!allowed.length) return
			if (!this.cachedReadReceiptsPrivacy) {
				const privacy = await sock.fetchPrivacySettings().catch(() => undefined)
				this.cachedReadReceiptsPrivacy = privacy?.readreceipts
			}
			await origSendReceipts(allowed, this.cachedReadReceiptsPrivacy === 'all' ? 'read' : 'read-self')
		}
		sock.sendReceipt = async (jid, participant, ids, type) => {
			if (READ_TYPES.has(type as string)) {
				const keys = ids.map(id => ({ remoteJid: jid, participant, id }))
				const allowed = await filter(keys)
				if (!allowed.length) return
				return origSendReceipt(jid, participant, allowed.map(k => k.id!), type)
			}
			return origSendReceipt(jid, participant, ids, type)
		}
		// Stealth presence gate: prevent accidental 'available' / 'composing' / 'recording' broadcasts.
		const origPresence = sock.sendPresenceUpdate.bind(sock)
		sock.sendPresenceUpdate = async (type, toJid) => {
			if (type === 'available' || type === 'composing' || type === 'recording') return
			return origPresence(type, toJid)
		}
	}

	/** Mark messages read locally; send a real receipt only if the gate allows it. */
	async markRead(chat: string, ids?: Set<string>): Promise<{ local: number; receiptSent: boolean }> {
		const canon = this.canonicalJid(chat)
		const list = this.messages.get(canon) ?? []
		const unread = list.filter(m => (!ids || ids.has(m.id)) && !m.fromMe && !m.readLocally && this.visible(m))
		if (!unread.length) return { local: 0, receiptSent: false }
		for (const m of unread) m.readLocally = true
		this.log.append('local-reads', { chat: canon, ids: unread.map(m => m.id) })
		this.emit('chat-updated', canon)
		const keys = unread.map(m => m.key).filter(Boolean)
		if (!keys.length || !this.sock || this.state !== 'open') return { local: unread.length, receiptSent: false }
		const allowed = await this.receiptAllowed(keys[0])
		await this.sock.readMessages(keys)
		return { local: unread.length, receiptSent: allowed && this.cachedReadReceiptsPrivacy === 'all' }
	}

	listed(list: string[], chat: string) {
		return list.some(j => this.canonicalJid(j) === chat)
	}

	visible(m: StoredMessage) {
		if (m.hiddenLocal) return false
		if (m.fromMe) return !m.isDeleted
		if (!this.policy.hidePromotions || isJidGroup(m.chat)) return true
		const contact = this.contacts.get(m.chat)
		const business = !!contact?.verifiedName || m.business
		if (m.isViewOnce || m.unavailable || (contact?.name && !business)) return true
		const brand = [m.pushName, contact?.verifiedName, contact?.notify, this.chatNames.get(m.chat)]
			.some(n => n && /^(?:reliance\s*)?(?:jio(?:mart|fiber|airfiber|care|digital)?|lenskart)(?:\b|_)/i.test(n))
		if (!brand && !business) return true
		if (/\b(?:otp|verification code|order (?:id|number|confirmed|shipped)|out for delivery|delivered|payment received|transaction id|refund issued|appointment confirmed|recharge successful)\b/i.test(m.text)) return true
		return !/(?:\b(?:offer|sale|discount|coupon|cashback|shop now|buy now|deal|promo code|unsubscribe|recharge (?:today|now))\b|%\s*off)/i.test(m.text)
	}

	timerMinutes(chat: string, ts = Date.now()) {
		const rules = this.policy.timers[chat] ?? this.policy.timers[this.contacts.get(chat)?.lid ?? '']
		if (rules) for (let i = rules.length - 1; i >= 0; i--) {
			if (rules[i].since <= ts) return rules[i].minutes
		}
		return 0
	}

	private tempPath(m: StoredMessage) {
		const name = createHash('sha256').update((m.key.remoteJid || m.chat) + '|' + m.id).digest('hex')
		return path.join(this.dir, 'temporary', name + '.json')
	}

	private saveTemporary(m: StoredMessage) {
		writeJsonAtomic(this.tempPath(m), { m, held: !!this.held.get(m.chat)?.includes(m) })
	}

	private scheduleExpiry() {
		clearTimeout(this.expiryTimer)
		const now = Date.now()
		let next = Infinity
		for (const [key, m] of this.temporary) {
			const read = m.deleteOnRead && (!!m.readAt || m.status === 'read' || m.status === 'played')
			const deadline = Math.min(m.expiresAt ?? Infinity, read ? (m.readAt ?? now) + (m.readDelay ?? 0) : Infinity)
			if (deadline > now) {
				next = Math.min(next, deadline)
				continue
			}
			const requested = !m.isDeleted && m.fromMe && (read || m.revokeOnExpiry)
			const revoke = requested && now - m.ts * 1000 < 48 * 3600000
			if (requested && !revoke) this.emit('status', 'Timed deletion failed. The remote removal window closed.')
			if (revoke) this.revokes.set(key, { chat: m.chat, key: m.key })
			this.log.append('expired', { chat: m.chat, id: m.id, ...(revoke ? { revoke: m.key } : {}) })
			this.expired.add(key)
			this.temporary.delete(key)
			this.retryMessages.delete(m.id)
			this.groupDelivery.delete(key)
			for (const bucket of [this.messages, this.held]) {
				const list = bucket.get(m.chat)
				const index = list?.indexOf(m) ?? -1
				if (list && index >= 0) list.splice(index, 1)
			}
			if (m.media) void fs.promises.rm(path.join(this.mediaDir, path.basename(m.media.fileName)), { force: true })
				.catch(e => this.emit('status', 'Expired file cleanup failed: ' + e))
			this.emit('chat-updated', m.chat)
			try {
				fs.rmSync(this.tempPath(m), { force: true })
			} catch (error) {
				this.emit('status', 'Expired message cleanup failed. ' + error)
			}
		}
		if (this.revokes.size) this.sendRevokes()
		if (Number.isFinite(next)) {
			this.expiryTimer = setTimeout(() => this.scheduleExpiry(), Math.min(next - now, 2_147_483_647))
			this.expiryTimer.unref()
		}
	}

	/** Request every outstanding timed deletion. Anything not sent is retried on the next connection. */
	private sendRevokes() {
		this.pendingRevokes = this.pendingRevokes.then(async () => {
			for (const [id, { chat, key }] of this.revokes) {
				if (!this.sock || this.state !== 'open') return
				if (this.attempted.has(id)) continue
				this.attempted.add(id)
				try {
					await this.sock.sendMessage(this.canonicalJid(chat), { delete: key })
					this.revokes.delete(id)
					this.attempted.delete(id)
					this.log.append('revoked', { chat, id: key.id })
				} catch (e) {
					this.emit('status', 'Timed deletion failed and will be retried: ' + e)
				}
			}
		})
	}

	private prepareSend(id: string, chat: string, deleteOnRead = false, readDelay = 0) {
		const minutes = this.timerMinutes(chat)
		this.sendRules.set(id, { chat, minutes, deleteOnRead, readDelay })
	}

	private applyEdit(key: WAMessageKey, text: string) {
		if (!key.remoteJid || !key.id || !text.trim()) return
		const chat = this.canonicalJid(key.remoteJid)
		const m = this.findMessageById(key.id, chat)
		if (!m || m.chat !== chat || m.fromMe !== !!key.fromMe || m.isDeleted || (m.edited && m.text === text)) return
		m.text = text
		m.edited = true
		m.editedAt = Date.now()
		if (m.fromMe) m.status = 'sent'
		this.retryMessages.delete(m.id)
		this.groupDelivery.delete(chat + '|' + m.id)
		if (this.temporary.has(chat + '|' + m.id)) this.saveTemporary(m)
		else this.log.append('edits', { chat, id: m.id, text, editedAt: m.editedAt })
		this.emit('chat-updated', chat)
	}

	async editMessage(raw: string, id: string, text: string) {
		const chat = this.canonicalJid(raw)
		const m = this.messages.get(chat)?.find(m => m.id === id)
		if (!m?.fromMe || !m.key?.fromMe || m.mediaRemoved || m.isViewOnce || m.unavailable || m.media || m.forwardBody || m.unsupported || !this.visible(m) || !text.trim())
			throw new Error('Select your own available text message.')
		if (Date.now() - m.ts * 1000 >= 900000) throw new Error('The edit window has closed. Send a correction instead.')
		if (!this.sock || this.state !== 'open') throw new Error('Connect before editing.')
		await this.sock.sendMessage(chat, { text, edit: m.key })
		this.applyEdit(m.key, text)
	}

	hideLocal(raw: string, id: string) {
		const chat = this.canonicalJid(raw)
		const m = this.messages.get(chat)?.find(m => m.id === id)
		if (!m) throw new Error('Message unavailable.')
		this.log.append('hidden-local', { chat, id })
		m.hiddenLocal = true
		this.emit('chat-updated', chat)
	}

	async deleteMessage(raw: string, id: string) {
		if (!this.sock || this.state !== 'open') throw new Error('Connect before deleting a message.')
		const chat = this.canonicalJid(raw)
		const m = this.messages.get(chat)?.find(m => m.id === id)
		if (!m?.fromMe || !m.key?.fromMe || m.isDeleted) throw new Error('Only your own available messages can be deleted.')
		await this.sock.sendMessage(chat, { delete: m.key })
		this.markDeleted(chat, id)
	}

	async forward(raw: string, id: string, destination: string) {
		const m = this.messages.get(this.canonicalJid(raw))?.find(m => m.id === id)
		if (!m || !this.visible(m) || m.mediaRemoved || m.previewOnly || m.unavailable) throw new Error('Original message unavailable.')
		if (!/^\d+(?:-\d+)?@(?:s\.whatsapp\.net|lid|g\.us)$/.test(destination)) throw new Error('Select a chat or enter a full phone number.')
		if (!m.media) {
			if (m.forwardBody) {
				return this.sendContent(destination, { forward: { key: m.key, message: m.forwardBody }, force: true })
			}
			if (m.unsupported) throw new Error('This message type cannot be forwarded.')
			return this.sendText(destination, m.text, undefined, true)
		}
		const media = m.media
		const bytes = await fs.promises.readFile(path.join(this.mediaDir, path.basename(media.fileName)))
		await this.sendMedia(destination, bytes, {
			fileName: media.originalName ?? media.fileName, mimetype: media.mimetype, forward: media,
			caption: MEDIA_PLACEHOLDERS.has(m.text) || m.text === media.originalName ? undefined : m.text
		})
	}

	// ---------- messages, media, anti-delete & view-once ----------

	private async downloadIncomingMedia(m: WAMessage, unwrapped: any, msgId: string): Promise<StoredMedia | undefined> {
		const spec = extractMediaSpec(unwrapped)
		if (!spec) return undefined
		if (spec.size && spec.size > MAX_MEDIA_BYTES) return undefined

		let previewOnly = false
		let buf: Buffer | undefined
		let kind = spec.kind
		let mimetype = spec.mimetype
		const mediaObj = spec.mediaObj

		// Some view-once messages have a direct path and media key but no URL.
		if (mediaObj?.mediaKey && (mediaObj.directPath || mediaObj.url)) {
			try {
				const stream = await downloadContentFromMessage(mediaObj, spec.kind)
				const chunks: Buffer[] = []
				let total = 0
				for await (const chunk of stream) {
					const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
					total += bytes.length
					if (total > MAX_MEDIA_BYTES) return undefined
					chunks.push(bytes)
				}
				if (total > 0 && total <= MAX_MEDIA_BYTES) buf = Buffer.concat(chunks)
			} catch (e) {
				this.sockLogger?.warn({ err: String(e), msgId }, 'direct media download failed')
			}
		}

		if (!buf && this.sock) {
			try {
				const downloaded = await downloadMediaMessage(
					{ ...m, message: unwrapped },
					'stream',
					{},
					{
						logger: this.sockLogger as any,
						reuploadRequest: this.sock.updateMediaMessage
					}
				)
				const chunks: Buffer[] = []
				let size = 0
				for await (const chunk of downloaded) {
					size += chunk.length
					if (size > MAX_MEDIA_BYTES) return undefined
					chunks.push(Buffer.from(chunk))
				}
				if (size) buf = Buffer.concat(chunks)
			} catch (e) {
				this.sockLogger?.warn({ err: String(e), msgId }, 'media download failed')
			}
		}

		// The embedded thumbnail is the only available image on some companion devices.
		if (!buf && kind === 'image' && mediaObj?.jpegThumbnail?.length) {
			buf = Buffer.from(mediaObj.jpegThumbnail)
			mimetype = 'image/jpeg'
			previewOnly = true
		}

		if (!buf?.length || buf.length > MAX_MEDIA_BYTES) return undefined
		await fs.promises.mkdir(this.mediaDir, { recursive: true })
		const safeId = msgId.replace(/[^a-zA-Z0-9_-]/g, '_')
		const ext = extFromMime(mimetype, spec.originalName, kind)
		const fileName = `${safeId}.${ext}`
		await fs.promises.writeFile(path.join(this.mediaDir, fileName), buf)
		this.scheduleMediaPrune()
		return {
			kind,
			fileName,
			mimetype,
			originalName: spec.originalName,
			size: buf.length,
			previewOnly,
			ptt: spec.ptt
		}
	}

	private queueMessage(m: WAMessage, live: boolean, fromHistory = false, unread = false) {
		const raw = m.key.remoteJid
		if (raw && isLidUser(raw) && m.key.remoteJidAlt) this.mapIdentity(jidNormalizedUser(raw), jidNormalizedUser(m.key.remoteJidAlt))
		const chat = raw ? this.canonicalJid(raw) : ''
		const previous = this.incomingByChat.get(chat) ?? Promise.resolve()
		const next = previous.catch(() => {}).then(() => this.onMessage(m, live, fromHistory, unread))
		this.incomingByChat.set(chat, next)
		void next.finally(() => {
			if (this.incomingByChat.get(chat) === next) this.incomingByChat.delete(chat)
		}).catch(() => {})
		return next
	}

	private async onMessage(m: WAMessage, live: boolean, fromHistory = false, unread = false) {
		const rawChat = m.key.remoteJid
		if (!rawChat || !m.key.id || rawChat.endsWith('@broadcast') || rawChat.endsWith('@newsletter')) return
		if (m.messageStubType === WAMessageStubType.REVOKE) {
			this.markDeleted(rawChat, m.key.id)
			if (!m.message) return
		}
		if (!m.message && m.messageStubType === WAMessageStubType.VIEWED_ONCE)
			m = { ...m, message: { viewOnceMessage: {} } }
		if (!m.message) return

		// Resolve LID <-> PN mapping up front so chats never fragment.
		const ids = await this.identities(rawChat, m.key.remoteJidAlt)
		let chat = this.canonicalJid(rawChat)

		// 1) Anti-delete: intercept REVOKE protocol messages (type 0) and keep original text + media.
		const protoMsg = m.message.protocolMessage
		if (protoMsg) {
			if (protoMsg.type === 0 && protoMsg.key?.id) {
				this.markDeleted(chat, protoMsg.key.id)
			}
			return
		}

		// 2) Emoji reactions: attach to target message instead of dropping.
		const reaction = m.message.reactionMessage
		if (reaction?.key?.id) {
			const target = this.findMessageById(reaction.key.id, chat)
			if (target) {
				const reactor = m.key.fromMe ? 'me' : this.canonicalJid(m.key.participant ?? chat)
				target.reactions ??= {}
				if (reaction.text) target.reactions[reactor] = reaction.text
				else delete target.reactions[reactor]
				this.log.append('reactions', { chat: target.chat, messageId: target.id, sender: reactor, emoji: reaction.text ?? '' })
				this.emit('chat-updated', target.chat)
			}
			return
		}

		// Skip non-chat system stanzas.
		const kind = Object.keys(m.message).filter(k => k !== 'messageContextInfo' && k !== 'senderKeyDistributionMessage')
		if (!kind.length || kind.every(k => IGNORED_KINDS.has(k))) return

		const { inner, isViewOnce } = unwrapMessage(m.message)
		const masked = !!inner.placeholderMessage
		const msgId = m.key.id!
		let messageKey = chat + '|' + msgId
		if (this.expired.has(messageKey) || this.expired.has(jidNormalizedUser(rawChat) + '|' + msgId)) return
		const ts = Number(m.messageTimestamp) || Math.floor(Date.now() / 1000)
		const pending = m.key.fromMe ? this.sendRules.get(msgId) : undefined
		const rule = pending && this.canonicalJid(pending.chat) === chat ? pending : undefined
		const minutes = rule?.minutes ?? this.timerMinutes(chat, ts * 1000)
		const expiresAt = minutes ? ts * 1000 + Math.round(minutes * 60_000) : undefined
		const readLocally = !!m.key.fromMe || (fromHistory && !unread)
		if (expiresAt && expiresAt <= Date.now() && !rule) return
		// Replays after a reconnect would be dropped by insert() anyway: skip them before downloading media.
		const previous = this.messages.get(chat)?.find(x => x.id === msgId) ?? this.held.get(chat)?.find(x => x.id === msgId)
		if (previous) {
			if ((!previous.previewOnly && !previous.unavailable) || !extractMediaSpec(inner) || previous.fromMe !== !!m.key.fromMe) return
			const media = await this.downloadIncomingMedia(m, inner, msgId)
			if (!media || media.previewOnly || this.expired.has(previous.chat + '|' + msgId)) return
			const text = messageText(m, inner)
			Object.assign(previous, { media, text, previewOnly: false, unavailable: false, unsupported: false, isViewOnce: isViewOnce || previous.isViewOnce })
			if (this.temporary.has(previous.chat + '|' + msgId)) this.saveTemporary(previous)
			else this.log.append('media-updates', { chat: previous.chat, id: msgId, text, media, isViewOnce: previous.isViewOnce })
			this.emit('chat-updated', previous.chat)
			return
		}
		// Cache new live outgoing content for decryption retries. Protocol stanzas and reactions returned
		// above; replays were just skipped; history imports would only push out recent sends.
		if (!fromHistory && !this.deleted.has(messageKey)) this.rememberRetryMessage(m)

		// Reuse pre-cached outgoing media if we just sent it; otherwise download incoming media.
		const preCached = m.key.fromMe ? this.pendingSentMedia.get(msgId) : undefined
		if (preCached) this.pendingSentMedia.delete(msgId)
		const media = preCached ?? (await this.downloadIncomingMedia(m, inner, msgId))
		// A contact mapping can arrive while the media download is in progress.
		chat = this.canonicalJid(chat)
		messageKey = chat + '|' + msgId
		const quoted = this.extractQuoted(inner, chat)

		const forwardType = ['contactMessage', 'contactsArrayMessage', 'locationMessage'].find(k => inner[k])
		const deletedAt = this.deleted.get(messageKey) ?? this.deleted.get(jidNormalizedUser(rawChat) + '|' + msgId)
		const stored: StoredMessage = {
			...(deletedAt ? { isDeleted: true, deletedAt } : {}),
			...(media?.previewOnly ? { previewOnly: true } : {}),
			...(!media && (masked || extractMediaSpec(inner) || isViewOnce && !inner.conversation && !inner.extendedTextMessage) ? { unavailable: true } : {}),
			id: msgId,
			chat,
			sender: m.key.fromMe ? 'me' : this.canonicalJid(m.key.participant ?? chat),
			fromMe: !!m.key.fromMe,
			pushName: m.pushName ?? undefined,
			text: messageText(m, inner),
			ts,
			...(expiresAt ? { expiresAt, revokeOnExpiry: !!rule } : {}),
			...(rule?.deleteOnRead ? { deleteOnRead: true, readDelay: rule.readDelay } : {}),
			...(m.verifiedBizName || inner.templateMessage || inner.buttonsMessage || inner.interactiveMessage ? { business: true } : {}),
			...(forwardType ? { forwardBody: { [forwardType]: inner[forwardType] } } : {}),
			...(!media && !forwardType && inner.conversation == null && !inner.extendedTextMessage ? { unsupported: true } : {}),
			key: m.key,
			readLocally,
			status: m.key.fromMe ? 'sent' : undefined,
			...(m.key.fromMe && typeof m.message.conversation === 'string' ? { retryTextOnly: true } : {}),
			...(media ? { media } : {}),
			...(isViewOnce ? { isViewOnce: true } : {}),
			...(quoted ? { quoted } : {})
		}

		if (m.pushName && !isJidGroup(chat) && !m.key.fromMe) {
			if (!this.chatNames.has(chat)) this.setName(chat, m.pushName)
			if (!this.contacts.get(chat)?.notify) this.upsertContacts([{ id: chat, notify: m.pushName }], true)
		}

		const isHeld = this.policy.studyMode && !stored.fromMe && this.matches(ids, this.policy.holdChats)
		if (!this.insert(isHeld ? this.held : this.messages, stored)) return

		if (rule) this.sendRules.delete(msgId)
		if (stored.fromMe) {
			const status = Math.max(Number(m.status ?? 0), rule?.status ?? 0)
			if (status >= 3) this.setStatus(m.key, status)
			for (const receipt of m.userReceipt ?? []) this.recordReceipt(m.key, receipt)
		}
		if (expiresAt || rule?.deleteOnRead) {
			this.temporary.set(messageKey, stored)
			this.saveTemporary(stored)
			this.scheduleExpiry()
			if (!this.temporary.has(messageKey)) return
		} else {
			this.log.append(isHeld ? 'held' : 'messages', stored)
		}
		if (!isHeld) this.emit('chat-updated', chat)
		if (live && !stored.fromMe && this.visible(stored)) this.emit(isHeld ? 'held' : 'message', stored)
		return true
	}

	private extractQuoted(inner: any, chat: string): QuotedInfo | undefined {
		const ctx =
			inner?.extendedTextMessage?.contextInfo ??
			inner?.imageMessage?.contextInfo ??
			inner?.videoMessage?.contextInfo ??
			inner?.audioMessage?.contextInfo ??
			inner?.documentMessage?.contextInfo ??
			inner?.stickerMessage?.contextInfo
		if (!ctx?.stanzaId || !ctx?.quotedMessage) return undefined
		const participant = ctx.participant ? this.canonicalJid(ctx.participant) : undefined
		const existing = this.findMessageById(ctx.stanzaId, chat)
		if (existing?.expiresAt || existing?.deleteOnRead || this.expired.has(chat + '|' + ctx.stanzaId)) return undefined
		const senderName = participant
			? this.isMe(participant)
				? 'You'
				: this.displayName(participant)
			: existing?.fromMe
				? 'You'
				: existing
					? (existing.pushName ?? this.displayName(existing.sender))
					: this.displayName(chat)
		const text = messageText({ key: { remoteJid: chat }, message: ctx.quotedMessage } as WAMessage)
		return { id: ctx.stanzaId, senderName, text }
	}

	private buildQuotedOption(chat: string, replyToId?: string): { quoted: WAMessage } | undefined {
		if (!replyToId) return undefined
		const target = this.findMessageById(replyToId, chat)
		// Don't silently send an unquoted message when the UI shows it as a reply.
		if (!target?.key || target.chat !== chat) throw new Error('The message you are replying to is no longer available. Cancel the reply and try again.')
		return {
			quoted: {
				key: target.key,
				message: quotedBody(target)
			} as WAMessage
		}
	}

	async sendText(chat: string, text: string, replyToId?: string, forward = false, once = false) {
		if (!text.trim()) return
		const content = forward ? { text, contextInfo: { isForwarded: true, forwardingScore: 1 } } : { text }
		if (once && isJidGroup(chat)) throw new Error('Read-triggered text requires a direct chat.')
		return this.sendContent(chat, content, replyToId, once)
	}

	private async sendContent(chat: string, content: AnyMessageContent, replyToId?: string, once = false) {
		if (!this.sock || this.state !== 'open') throw new Error(this.id + ' is not connected.')
		const canon = this.canonicalJid(chat)
		const opts = this.buildQuotedOption(canon, replyToId)
		const messageId = generateMessageIDV2(this.sock.user?.id)
		this.prepareSend(messageId, canon, once, once ? 5000 : 0)
		try {
			const sent = await this.sock.sendMessage(canon, content, { ...opts, messageId })
			if (sent?.message) await this.queueMessage(sent, false).catch(e => this.emit('status', 'Message sent, local storage failed. ' + e))
		} finally {
			if (this.sendRules.has(messageId)) setTimeout(() => this.sendRules.delete(messageId), 60_000).unref()
		}
	}

	async sendMedia(
		chat: string,
		buffer: Buffer,
		opts: { fileName: string; mimetype: string; caption?: string; replyToId?: string; viewOnce?: boolean; deleteOnRead?: boolean; forward?: StoredMedia }
	) {
		if (!this.sock || this.state !== 'open') throw new Error(`${this.id} is not connected.`)
		if (!buffer.length) throw new Error('File is empty.')
		if (buffer.length > MAX_MEDIA_BYTES) throw new Error('File exceeds the 25 MB limit.')

		const canon = this.canonicalJid(chat)
		const safeOriginal = path.basename(opts.fileName || 'file').replace(/[\r\n]/g, '')
		const mime = (opts.mimetype || 'application/octet-stream').split(';')[0].trim().toLowerCase()
		const caption = opts.caption?.trim() || undefined
		const sendOpts = this.buildQuotedOption(canon, opts.replyToId)

		let kind: StoredMedia['kind']
		let payload: any
		// Only formats WhatsApp shows as photos; HEIC, BMP, TIFF, AVIF, GIF, SVG and the like go as documents.
		if (opts.forward?.kind === 'sticker') {
			kind = 'sticker'
			payload = { sticker: buffer, mimetype: mime }
		} else if (opts.forward?.kind === 'document') {
			kind = 'document'
			payload = { document: buffer, mimetype: mime, fileName: safeOriginal, ...(caption ? { caption } : {}) }
		} else if (mime === 'image/jpeg' || mime === 'image/png' || mime === 'image/webp') {
			kind = 'image'
			payload = { image: buffer, mimetype: mime, ...(caption ? { caption } : {}) }
		} else if (mime.startsWith('video/')) {
			kind = 'video'
			payload = { video: buffer, mimetype: mime, ...(caption ? { caption } : {}) }
		} else if (mime.startsWith('audio/')) {
			kind = 'audio'
			payload = { audio: buffer, mimetype: mime, ptt: !!opts.forward?.ptt }
		} else {
			kind = 'document'
			payload = { document: buffer, mimetype: mime, fileName: safeOriginal, ...(caption ? { caption } : {}) }
		}

		if (opts.forward) payload.contextInfo = { isForwarded: true, forwardingScore: 1 }
		if (opts.viewOnce) {
			if (kind === 'audio' && mime === 'audio/ogg' && !caption) payload.ptt = true
			else if (kind !== 'image' && kind !== 'video') throw new Error('View Once requires a photo, video or Ogg voice note without a caption.')
			payload.viewOnce = true
		}
		if (opts.deleteOnRead && (isJidGroup(canon) || opts.viewOnce || (kind === 'audio' && caption))) {
			throw new Error('Delete after read requires a direct chat and no separate audio caption.')
		}

		// Pick the message id ourselves and cache the media under it *before* sending: Baileys emits the
		// echo upsert for our own message while sendMessage is still running, and onMessage must find it
		// here instead of downloading the file we just uploaded.
		const msgId = generateMessageIDV2(this.sock.user?.id)
		await fs.promises.mkdir(this.mediaDir, { recursive: true })
		const safeId = msgId.replace(/[^a-zA-Z0-9_-]/g, '_')
		const ext = extFromMime(mime, safeOriginal, kind)
		const storedName = `${safeId}.${ext}`
		const storedPath = path.join(this.mediaDir, storedName)
		await fs.promises.writeFile(storedPath, buffer)
		this.scheduleMediaPrune()
		const storedMedia: StoredMedia = {
			kind,
			fileName: storedName,
			mimetype: mime,
			originalName: safeOriginal,
			size: buffer.length,
			ptt: payload.ptt
		}
		this.prepareSend(msgId, canon, opts.deleteOnRead)
		this.pendingSentMedia.set(msgId, storedMedia)
		try {
			const sent = await this.sock.sendMessage(canon, payload, { ...sendOpts, messageId: msgId })
			if (sent?.message) await this.queueMessage(sent, false).catch(e => this.emit('status', 'Message sent, local storage failed. ' + e))
		} catch (e) {
			this.sendRules.delete(msgId)
			this.pendingSentMedia.delete(msgId)
			await fs.promises.rm(storedPath, { force: true }).catch(() => {})
			throw e
		}
		setTimeout(() => {
			this.pendingSentMedia.delete(msgId)
			this.sendRules.delete(msgId)
		}, 60_000).unref()
		// If the echo was stored without media anyway, attach it now.
		const existing = this.findMessageById(msgId, canon)
		if (existing && !existing.media) {
			existing.media = storedMedia
			this.emit('chat-updated', canon)
		}
		// WhatsApp audio messages do not carry captions. Send the text separately so it is not lost.
		if (kind === 'audio' && caption) {
			try {
				await this.sendText(canon, caption, opts.replyToId)
			} catch {
				// Tell the UI the audio succeeded, so retrying only resends the text.
				return { captionSent: false }
			}
		}
		return { captionSent: true }
	}

	/** Move held messages back into the inbox. Returns how many moved. */
	release(chat?: string): number {
		const target = chat ? this.canonicalJid(chat) : undefined
		let n = 0
		for (const [c, msgs] of [...this.held]) {
			if (target && c !== target) continue
			this.log.append('released', { chat: c, ids: msgs.map(m => m.id) })
			if (!this.messages.has(c)) this.messages.set(c, [])
			this.messages.get(c)!.push(...msgs)
			this.messages.get(c)!.sort((a, b) => a.ts - b.ts)
			// Released messages now count for chat recency, like any inbox message.
			if (msgs.length) this.touchChat(c, !!isJidGroup(c), Math.max(...msgs.map(m => m.ts)))
			n += msgs.length
			this.held.delete(c)
			this.emit('chat-updated', c)
		}
		return n
	}

	// ---------- call policy (blocklist / allowlist / everyone) ----------

	async decideCall(c: WACallEvent): Promise<{ allowed: boolean; reason: string }> {
		const rule = this.policy.calls
		if (!this.policy.studyMode) return { allowed: true, reason: 'study mode off' }
		if (rule.mode === 'everyone') return { allowed: true, reason: 'everyone allowed' }
		const ids = await this.identities(c.from, c.callerPn)
		if (rule.mode === 'blocklist') {
			if (this.matches(ids, rule.blocklist)) return { allowed: false, reason: 'on call blocklist' }
			return { allowed: true, reason: 'not on blocklist' }
		}
		// allowlist mode
		if (this.matches(ids, rule.allowlist)) return { allowed: true, reason: 'on call allowlist' }
		const known = [...ids].some(j => !!this.contacts.get(this.canonicalJid(j))?.name)
		if (!known && rule.allowUnknown) return { allowed: true, reason: 'unknown callers allowed' }
		return { allowed: false, reason: known ? 'not on call allowlist' : 'unknown caller' }
	}

	private async onCall(c: WACallEvent) {
		if (c.status !== 'offer') {
			this.log.append('calls', { callId: c.id, from: c.from, status: c.status })
			return
		}
		const { allowed, reason } = await this.decideCall(c)
		const attempt: CallAttempt = {
			callId: c.id,
			from: this.canonicalJid(c.callerPn ?? c.from),
			isVideo: !!c.isVideo,
			isGroup: !!c.isGroup,
			date: c.date.toISOString(),
			allowed,
			reason
		}
		this.log.append('calls', { ...attempt, status: 'offer' })
		// Delivered late and too old to still be ringing. A recent queued offer may be, so it still alerts.
		if (allowed && c.offline && Date.now() - c.date.getTime() > 60_000) {
			this.emit('status', `missed call from ${this.displayName(attempt.from)} at ${c.date.toLocaleString()}`)
			return
		}
		// Blocked calls are logged silently (never send rejectCall, which alerts the caller).
		this.emit(allowed ? 'call' : 'blocked-call', attempt)
	}
}

const IGNORED_KINDS = new Set(['pollUpdateMessage', 'keepInChatMessage', 'encReactionMessage'])

function unwrapMessage(msg: any): { inner: any; isViewOnce: boolean } {
	let cur = msg
	let isViewOnce = false
	for (let i = 0; i < 6; i++) {
		if (cur?.deviceSentMessage?.message) {
			cur = cur.deviceSentMessage.message
			continue
		}
		if (cur?.ephemeralMessage?.message) {
			cur = cur.ephemeralMessage.message
			continue
		}
		if (cur?.viewOnceMessage || cur?.viewOnceMessageV2 || cur?.viewOnceMessageV2Extension) isViewOnce = true
		if (cur?.viewOnceMessage?.message) {
			cur = cur.viewOnceMessage.message
			continue
		}
		if (cur?.viewOnceMessageV2?.message) {
			cur = cur.viewOnceMessageV2.message
			continue
		}
		if (cur?.viewOnceMessageV2Extension?.message) {
			cur = cur.viewOnceMessageV2Extension.message
			continue
		}
		if (cur?.documentWithCaptionMessage?.message) {
			cur = cur.documentWithCaptionMessage.message
			continue
		}
		if (cur?.editedMessage?.message) {
			cur = cur.editedMessage.message
			continue
		}
		if (cur?.associatedChildMessage?.message) {
			cur = cur.associatedChildMessage.message
			continue
		}
		break
	}
	if (cur?.imageMessage?.viewOnce || cur?.videoMessage?.viewOnce || cur?.audioMessage?.viewOnce) {
		isViewOnce = true
	}
	return { inner: cur ?? msg, isViewOnce }
}

function extractMediaSpec(
	inner: any
): { kind: StoredMedia['kind']; mimetype: string; originalName?: string; size?: number; ptt?: boolean; mediaObj: any } | null {
	if (inner.imageMessage) {
		return {
			kind: 'image',
			mimetype: inner.imageMessage.mimetype || 'image/jpeg',
			size: Number(inner.imageMessage.fileLength ?? 0) || undefined,
			mediaObj: inner.imageMessage
		}
	}
	if (inner.videoMessage) {
		return {
			kind: 'video',
			mimetype: inner.videoMessage.mimetype || 'video/mp4',
			size: Number(inner.videoMessage.fileLength ?? 0) || undefined,
			mediaObj: inner.videoMessage
		}
	}
	if (inner.audioMessage) {
		return {
			kind: 'audio',
			mimetype: inner.audioMessage.mimetype || 'audio/ogg',
			size: Number(inner.audioMessage.fileLength ?? 0) || undefined,
			ptt: !!inner.audioMessage.ptt,
			mediaObj: inner.audioMessage
		}
	}
	if (inner.stickerMessage) {
		return {
			kind: 'sticker',
			mimetype: inner.stickerMessage.mimetype || 'image/webp',
			size: Number(inner.stickerMessage.fileLength ?? 0) || undefined,
			mediaObj: inner.stickerMessage
		}
	}
	if (inner.documentMessage) {
		return {
			kind: 'document',
			mimetype: inner.documentMessage.mimetype || 'application/octet-stream',
			originalName: inner.documentMessage.fileName || undefined,
			size: Number(inner.documentMessage.fileLength ?? 0) || undefined,
			mediaObj: inner.documentMessage
		}
	}
	return null
}

function extFromMime(mime: string, originalName: string | undefined, kind: StoredMedia['kind']): string {
	if (originalName) {
		const ext = path.extname(originalName).replace(/^\./, '').replace(/[^a-zA-Z0-9]/g, '').toLowerCase()
		if (ext && ext.length <= 8) return ext
	}
	const clean = mime.split(';')[0].trim().toLowerCase()
	const map: Record<string, string> = {
		'image/jpeg': 'jpg',
		'image/png': 'png',
		'image/webp': 'webp',
		'image/gif': 'gif',
		'video/mp4': 'mp4',
		'video/webm': 'webm',
		'audio/ogg': 'ogg',
		'audio/mpeg': 'mp3',
		'audio/mp4': 'm4a',
		'application/pdf': 'pdf'
	}
	if (map[clean]) return map[clean]
	return kind === 'image' ? 'jpg' : kind === 'video' ? 'mp4' : kind === 'audio' ? 'ogg' : kind === 'sticker' ? 'webp' : 'bin'
}

/** Placeholder texts messageText() makes up for media without a caption. */
const MEDIA_PLACEHOLDERS = new Set(['📷 Photo', '🎥 Video', '🎤 Voice message', '🎵 Audio', '✨ Sticker'])

/** Rebuild a quotable message body from what we stored, so a reply to a photo quotes a photo, not its placeholder text. */
function quotedBody(target: StoredMessage): any {
	const med = target.media
	if (!med) return { conversation: target.text }
	const caption = MEDIA_PLACEHOLDERS.has(target.text) ? {} : { caption: target.text }
	switch (med.kind) {
		case 'image':
			return { imageMessage: { mimetype: med.mimetype, ...caption } }
		case 'video':
			return { videoMessage: { mimetype: med.mimetype, ...caption } }
		case 'audio':
			return { audioMessage: { mimetype: med.mimetype, ptt: !!med.ptt } }
		case 'sticker':
			return { stickerMessage: { mimetype: med.mimetype } }
		default:
			return {
				documentMessage: {
					mimetype: med.mimetype,
					fileName: med.originalName,
					...(target.text !== med.originalName ? caption : {})
				}
			}
	}
}

export function messageText(m: WAMessage, preUnwrapped?: any): string {
	const inner = preUnwrapped ?? unwrapMessage(m.message!).inner
	return (
		(inner.viewOnceMessage || inner.viewOnceMessageV2 || inner.viewOnceMessageV2Extension ? 'View once · Open WhatsApp on your phone' : undefined) ??
		(inner.placeholderMessage ? 'Restricted message · Open WhatsApp on your phone' : undefined) ??
		inner.contactMessage?.displayName ??
		inner.contactsArrayMessage?.displayName ??
		(inner.locationMessage ? inner.locationMessage.name || 'Location' : undefined) ??
		inner.buttonsMessage?.contentText ??
		inner.interactiveMessage?.body?.text ??
		inner.templateMessage?.hydratedTemplate?.hydratedContentText ??
		inner.conversation ??
		inner.extendedTextMessage?.text ??
		(inner.imageMessage?.caption || undefined) ??
		(inner.videoMessage?.caption || undefined) ??
		(inner.documentMessage?.caption || undefined) ??
		inner.documentMessage?.fileName ??
		(inner.imageMessage ? '📷 Photo' : undefined) ??
		(inner.videoMessage ? '🎥 Video' : undefined) ??
		(inner.audioMessage ? (inner.audioMessage.ptt ? '🎤 Voice message' : '🎵 Audio') : undefined) ??
		(inner.stickerMessage ? '✨ Sticker' : undefined) ??
		`[${Object.keys(inner)[0] ?? 'message'}]`
	)
}
