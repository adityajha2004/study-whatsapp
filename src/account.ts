import fs from 'node:fs'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import pino from 'pino'
import makeWASocket, {
	ALL_WA_PATCH_NAMES,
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
	isViewOnce?: boolean
	isDeleted?: boolean
	deletedAt?: number
	/** Map of normalized sender JID -> emoji reaction string. */
	reactions?: Record<string, string>
	quoted?: QuotedInfo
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
	private readonly incomingByChat = new Map<string, Promise<void>>()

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

	/** Is this account's login saved on disk? */
	get isLinked() {
		return fs.existsSync(path.join(this.dir, 'auth', 'creds.json'))
	}

	// ---------- persistence ----------

	private restore() {
		try {
			const list = JSON.parse(fs.readFileSync(path.join(this.dir, 'contacts.json'), 'utf8')) as ContactInfo[]
			for (const c of list) {
				this.contacts.set(c.jid, c)
				for (const j of [c.jid, c.lid]) if (j) this.knownContacts.add(j)
				if (c.lid && c.phone) this.lidToPn.set(c.lid, `${c.phone}@s.whatsapp.net`)
			}
		} catch {}
		try {
			const names = JSON.parse(fs.readFileSync(path.join(this.dir, 'names.json'), 'utf8')) as Record<string, string>
			for (const [j, n] of Object.entries(names)) this.chatNames.set(j, n)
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

		// Replay outgoing receipt statuses so blue ticks survive restarts.
		const rank: Record<string, number> = { sent: 1, delivered: 2, read: 3, played: 4 }
		for (const r of this.log.read<{ chat?: string; messageId?: string; status?: string }>('receipts')) {
			if (!r.messageId || !r.status || !(r.status in rank)) continue
			const msg = this.findMessageById(r.messageId, r.chat)
			if (!msg || !msg.fromMe) continue
			if (rank[r.status] > rank[msg.status ?? 'sent']) {
				msg.status = r.status as StoredMessage['status']
			}
		}

		// Replay anti-delete markers.
		for (const d of this.log.read<{ chat?: string; messageId?: string; deletedAt?: number }>('deletes')) {
			if (!d.messageId) continue
			const msg = this.findMessageById(d.messageId, d.chat)
			if (msg) {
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
			if (lid && pnJid) this.lidToPn.set(lid, pnJid)
			const key = pnJid ?? id
			const prev = this.contacts.get(key) ?? (lid ? this.contacts.get(lid) : undefined)
			if (prev && prev.jid !== key) this.contacts.delete(prev.jid)
			const next: ContactInfo = {
				jid: key,
				lid: lid ?? prev?.lid,
				phone: pnJid?.split('@')[0] ?? prev?.phone,
				name: c.name || prev?.name,
				notify: c.notify || c.verifiedName || prev?.notify,
				hasChatHistory: markChatHistory || prev?.hasChatHistory || undefined
			}
			if (JSON.stringify(prev) === JSON.stringify(next)) continue
			this.contacts.set(key, next)
			changed = true
			for (const j of [key, lid]) if (j) this.knownContacts.add(j)
			for (const j of [key, lid]) {
				if (!j) continue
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
		if (!name || this.chatNames.get(jid) === name) return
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
		this.state = 'connecting'

		let auth: Awaited<ReturnType<typeof useMultiFileAuthState>>
		let sock: WASocket
		try {
			auth = await useMultiFileAuthState(path.join(this.dir, 'auth'))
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

		sock.ev.on('creds.update', saveCreds)

		sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
			// Ignore events from a superseded socket instance.
			if (this.sock !== sock) return
			if (qr) {
				this.state = 'qr'
				this.emit('status', `scan this QR in WhatsApp > Linked devices > Link a device`)
				this.emit('qr', qr)
			}
			if (connection === 'open') {
				this.state = 'open'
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

		sock.ev.on('contacts.upsert', contacts => this.upsertContacts(contacts))
		sock.ev.on('contacts.update', contacts => this.upsertContacts(contacts))

		// Sent right after linking: sync contacts with chat history & participating groups.
		sock.ev.on('messaging-history.set', async ({ chats, contacts, messages, lidPnMappings }) => {
			for (const m of lidPnMappings ?? []) {
				if (m.lid && m.pn) this.lidToPn.set(jidNormalizedUser(m.lid), jidNormalizedUser(m.pn))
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
					historyContacts.push({ id: jid, name: c.name ?? undefined })
				}
			}
			if (historyContacts.length) this.upsertContacts(historyContacts, true)

			// Only load old chat messages if explicitly enabled; default keeps only contacts & groups.
			let importedMessages = 0
			if (this.policy.syncHistoryMessages) {
				for (const m of messages) {
					await this.queueMessage(m, false, true)
					importedMessages++
				}
				for (const c of chats) {
					const n = c.unreadCount ?? 0
					const canon = c.id ? this.canonicalJid(c.id) : ''
					const list = canon ? this.messages.get(canon) : undefined
					if (!list || n <= 0) continue
					list.filter(m => !m.fromMe).slice(-n).forEach(m => (m.readLocally = false))
					this.emit('chat-updated', canon)
				}
			}
			this.saveSoon()
			this.emit('history', { chats: chats.length, contacts: this.contacts.size, groups: this.groups.size, messages: importedMessages })
			this.emit('chat-updated', '')
		})

		sock.ev.on('chats.upsert', chats => {
			for (const c of chats) {
				if (!c.id) continue
				const jid = this.canonicalJid(c.id)
				if (c.name) this.setName(jid, c.name)
				this.touchChat(jid, !!isJidGroup(jid), Number(c.conversationTimestamp ?? 0))
			}
		})

		sock.ev.on('groups.upsert', groups => {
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
			for (const m of messages) {
				void this.queueMessage(m, type === 'notify').catch(e => this.emit('status', `message failed: ${e}`))
			}
		})

		// Incoming receipts for messages you sent (1:1): status 3 delivered, 4 read, 5 played.
		sock.ev.on('messages.update', updates => {
			for (const { key, update } of updates) {
				if (!key.fromMe || update.status == null || update.status < 2) continue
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
			for (const { key, receipt } of receipts) {
				if (this.isMe(receipt.userJid)) {
					if (!key.fromMe && receipt.readTimestamp) {
						const chat = key.remoteJid ? this.canonicalJid(key.remoteJid) : ''
						this.log.append('self-reads', { chat, messageId: key.id })
						this.emit('self-read', chat)
					}
					continue
				}
				if (!key.fromMe) continue
				if (receipt.readTimestamp) this.setStatus(key, 4)
				else if (receipt.playedTimestamp) this.setStatus(key, 5)
				this.log.append('receipts', {
					chat: key.remoteJid ? this.canonicalJid(key.remoteJid) : key.remoteJid,
					messageId: key.id,
					user: receipt.userJid,
					status: receipt.readTimestamp ? 'read' : receipt.playedTimestamp ? 'played' : 'delivered'
				})
			}
		})

		sock.ev.on('call', calls => {
			for (const c of calls) void this.onCall(c)
		})
	}

	private setStatus(key: WAMessageKey, status: number) {
		const names = ['sent', 'sent', 'sent', 'delivered', 'read', 'played'] as const
		const m = key.id ? this.findMessageById(key.id, key.remoteJid) : undefined
		if (!m) return
		const next = names[Math.min(status, 5)]
		if (names.indexOf(next) > names.indexOf(m.status ?? 'sent') || !m.status) {
			m.status = next
			this.emit('chat-updated', m.chat)
		}
	}

	async disconnect() {
		this.stopped = true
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
		this.retryMessages.delete(m.key.id)
		this.retryMessages.set(m.key.id, { chat: this.canonicalJid(m.key.remoteJid), message: m.message })
		if (this.retryMessages.size > 1000) this.retryMessages.delete(this.retryMessages.keys().next().value!)
	}

	/** Return original content, or a persisted fallback only for plain outgoing text. */
	lookupMessageForRetry(key: WAMessageKey) {
		if (!key.id) return undefined
		const cached = this.retryMessages.get(key.id)
		if (cached && (!key.remoteJid || cached.chat === this.canonicalJid(key.remoteJid))) return cached.message
		// The fallback search spans every chat, so only answer for the chat the retry came from.
		if (!key.remoteJid) return undefined
		const m = this.findMessageById(key.id, key.remoteJid)
		return m?.fromMe && m.retryTextOnly && m.chat === this.canonicalJid(key.remoteJid) ? { conversation: m.text } : undefined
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

			// Which messages use each file. Deleted and one-time media are the copies this app promises
			// to keep, so they are never evicted.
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
			const evictable = files.filter(f => !(users.get(path.basename(f.full)) ?? []).some(m => m.isDeleted || m.isViewOnce))
			evictable.sort((a, b) => a.mtimeMs - b.mtimeMs)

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
		if (lid && pnGiven) this.lidToPn.set(lid, pnGiven)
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
						this.lidToPn.set(n, norm)
					}
				}
			} else if (n.endsWith('@s.whatsapp.net')) {
				const lidMapped = await this.sock?.signalRepository.lidMapping.getLIDForPN(n).catch(() => null)
				if (lidMapped) {
					const norm = jidNormalizedUser(lidMapped)
					out.add(norm)
					this.lidToPn.set(norm, n)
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
				const privacy = await sock.fetchPrivacySettings().catch(() => ({ readreceipts: 'all' }))
				this.cachedReadReceiptsPrivacy = privacy.readreceipts ?? 'all'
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
	async markRead(chat: string): Promise<{ local: number; receiptSent: boolean }> {
		const canon = this.canonicalJid(chat)
		const list = this.messages.get(canon) ?? []
		const unread = list.filter(m => !m.fromMe && !m.readLocally)
		unread.forEach(m => (m.readLocally = true))
		if (!unread.length) return { local: 0, receiptSent: false }
		this.log.append('local-reads', { chat: canon, ids: unread.map(m => m.id) })
		this.emit('chat-updated', canon)
		const keys = unread.map(m => m.key).filter(Boolean)
		if (!keys.length || !this.sock || this.state !== 'open') return { local: unread.length, receiptSent: false }
		const allowed = await this.receiptAllowed(keys[0])
		await this.sock.readMessages(keys)
		return { local: unread.length, receiptSent: allowed }
	}

	// ---------- messages, media, anti-delete & view-once ----------

	private async downloadIncomingMedia(m: WAMessage, unwrapped: any, msgId: string): Promise<StoredMedia | undefined> {
		const spec = extractMediaSpec(unwrapped)
		if (!spec) return undefined
		if (spec.size && spec.size > MAX_MEDIA_BYTES) return undefined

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
					if (total > MAX_MEDIA_BYTES) break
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
					'buffer',
					{},
					{
						logger: this.sockLogger as any,
						reuploadRequest: this.sock.updateMediaMessage
					}
				)
				if (downloaded?.length && downloaded.length <= MAX_MEDIA_BYTES) buf = downloaded
			} catch (e) {
				this.sockLogger?.warn({ err: String(e), msgId }, 'media download failed')
			}
		}

		// The embedded thumbnail is the only available image on some companion devices.
		if (!buf && kind === 'image' && mediaObj?.jpegThumbnail?.length) {
			buf = Buffer.from(mediaObj.jpegThumbnail)
			mimetype = 'image/jpeg'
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
			ptt: spec.ptt
		}
	}

	private queueMessage(m: WAMessage, live: boolean, fromHistory = false): Promise<void> {
		const chat = m.key.remoteJid ? this.canonicalJid(m.key.remoteJid) : ''
		const previous = this.incomingByChat.get(chat) ?? Promise.resolve()
		const next = previous.catch(() => {}).then(() => this.onMessage(m, live, fromHistory))
		this.incomingByChat.set(chat, next)
		void next.finally(() => {
			if (this.incomingByChat.get(chat) === next) this.incomingByChat.delete(chat)
		}).catch(() => {})
		return next
	}

	private async onMessage(m: WAMessage, live: boolean, fromHistory = false) {
		const rawChat = m.key.remoteJid
		if (!rawChat || rawChat === 'status@broadcast' || !m.message) return

		// Resolve LID <-> PN mapping up front so chats never fragment.
		const ids = await this.identities(rawChat, m.key.remoteJidAlt)
		const chat = this.canonicalJid(rawChat)

		// 1) Anti-delete: intercept REVOKE protocol messages (type 0) and keep original text + media.
		const protoMsg = m.message.protocolMessage
		if (protoMsg) {
			if (protoMsg.type === 0 && protoMsg.key?.id) {
				const target = this.findMessageById(protoMsg.key.id, chat)
				if (target && !target.isDeleted) {
					target.isDeleted = true
					target.deletedAt = Date.now()
					this.log.append('deletes', { chat: target.chat, messageId: target.id, deletedAt: target.deletedAt })
					this.emit('chat-updated', target.chat)
				}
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
		const msgId = m.key.id!
		// Replays after a reconnect would be dropped by insert() anyway: skip them before downloading media.
		if ([this.messages, this.held].some(b => b.get(chat)?.some(x => x.id === msgId))) return
		// Cache new live outgoing content for decryption retries. Protocol stanzas and reactions returned
		// above; replays were just skipped; history imports would only push out recent sends.
		if (!fromHistory) this.rememberRetryMessage(m)

		// Reuse pre-cached outgoing media if we just sent it; otherwise download incoming media.
		const preCached = this.pendingSentMedia.get(msgId)
		if (preCached) this.pendingSentMedia.delete(msgId)
		const media = preCached ?? (await this.downloadIncomingMedia(m, inner, msgId))
		const quoted = this.extractQuoted(inner, chat)

		const stored: StoredMessage = {
			id: msgId,
			chat,
			sender: m.key.fromMe ? 'me' : this.canonicalJid(m.key.participant ?? chat),
			fromMe: !!m.key.fromMe,
			pushName: m.pushName ?? undefined,
			text: messageText(m, inner),
			ts: Number(m.messageTimestamp ?? Math.floor(Date.now() / 1000)),
			key: m.key,
			readLocally: !!m.key.fromMe || fromHistory,
			status: m.key.fromMe ? 'sent' : undefined,
			...(m.key.fromMe && typeof m.message.conversation === 'string' ? { retryTextOnly: true } : {}),
			...(media ? { media } : {}),
			...(isViewOnce ? { isViewOnce: true } : {}),
			...(quoted ? { quoted } : {})
		}

		if (m.pushName && !isJidGroup(chat) && !m.key.fromMe && !this.chatNames.has(chat)) {
			this.setName(chat, m.pushName)
		}

		const isHeld = this.policy.studyMode && !stored.fromMe && this.matches(ids, this.policy.holdChats)
		if (!this.insert(isHeld ? this.held : this.messages, stored)) return

		this.log.append(isHeld ? 'held' : 'messages', stored)
		if (!isHeld) this.emit('chat-updated', chat)
		if (live && !stored.fromMe) this.emit(isHeld ? 'held' : 'message', stored)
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
		if (!target?.key) throw new Error('The message you are replying to is no longer available. Cancel the reply and try again.')
		return {
			quoted: {
				key: target.key,
				message: quotedBody(target)
			} as WAMessage
		}
	}

	async sendText(chat: string, text: string, replyToId?: string) {
		if (!this.sock || this.state !== 'open') throw new Error(`${this.id} is not connected.`)
		if (!text.trim()) return
		const canon = this.canonicalJid(chat)
		const opts = this.buildQuotedOption(canon, replyToId)
		const sent = await this.sock.sendMessage(canon, { text }, opts)
		if (sent) this.rememberRetryMessage(sent)
	}

	async sendMedia(
		chat: string,
		buffer: Buffer,
		opts: { fileName: string; mimetype: string; caption?: string; replyToId?: string }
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
		if (mime === 'image/jpeg' || mime === 'image/png' || mime === 'image/webp') {
			kind = 'image'
			payload = { image: buffer, mimetype: mime, ...(caption ? { caption } : {}) }
		} else if (mime.startsWith('video/')) {
			kind = 'video'
			payload = { video: buffer, mimetype: mime, ...(caption ? { caption } : {}) }
		} else if (mime.startsWith('audio/')) {
			kind = 'audio'
			payload = { audio: buffer, mimetype: mime, ptt: false }
		} else {
			kind = 'document'
			payload = { document: buffer, mimetype: mime, fileName: safeOriginal, ...(caption ? { caption } : {}) }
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
			size: buffer.length
		}
		this.pendingSentMedia.set(msgId, storedMedia)
		// unref: never keep the process alive just to expire this cache entry.
		setTimeout(() => this.pendingSentMedia.delete(msgId), 60_000).unref()

		try {
			const sent = await this.sock.sendMessage(canon, payload, { ...sendOpts, messageId: msgId })
			if (sent) this.rememberRetryMessage(sent)
		} catch (e) {
			this.pendingSentMedia.delete(msgId)
			await fs.promises.rm(storedPath, { force: true }).catch(() => {})
			throw e
		}
		// If the echo was stored without media anyway, attach it now.
		const existing = this.findMessageById(msgId, canon)
		if (existing && !existing.media) {
			existing.media = storedMedia
			this.emit('chat-updated', canon)
		}
		// WhatsApp audio messages do not carry captions. Send the text separately so it is not lost.
		if (kind === 'audio' && caption) {
			try {
				const sent = await this.sock.sendMessage(canon, { text: caption }, sendOpts)
				if (sent) this.rememberRetryMessage(sent)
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
		const known = [...ids].some(j => this.knownContacts.has(j))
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
		if (cur?.viewOnceMessage?.message) {
			isViewOnce = true
			cur = cur.viewOnceMessage.message
			continue
		}
		if (cur?.viewOnceMessageV2?.message) {
			isViewOnce = true
			cur = cur.viewOnceMessageV2.message
			continue
		}
		if (cur?.viewOnceMessageV2Extension?.message) {
			isViewOnce = true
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
		inner.conversation ??
		inner.extendedTextMessage?.text ??
		inner.imageMessage?.caption ??
		inner.videoMessage?.caption ??
		inner.documentMessage?.caption ??
		inner.documentMessage?.fileName ??
		(inner.imageMessage ? '📷 Photo' : undefined) ??
		(inner.videoMessage ? '🎥 Video' : undefined) ??
		(inner.audioMessage ? (inner.audioMessage.ptt ? '🎤 Voice message' : '🎵 Audio') : undefined) ??
		(inner.stickerMessage ? '✨ Sticker' : undefined) ??
		`[${Object.keys(inner)[0] ?? 'message'}]`
	)
}
