import fs from 'node:fs'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import pino from 'pino'
import makeWASocket, {
	Browsers,
	DisconnectReason,
	isJidGroup,
	isLidUser,
	jidNormalizedUser,
	useMultiFileAuthState,
	ALL_WA_PATCH_NAMES,
	type Contact,
	type WACallEvent,
	type WAMessage,
	type WAMessageKey,
	type WASocket
} from 'baileys'
import { DATA_DIR, type AccountPolicy } from './policy.js'
import { EventLog } from './store.js'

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

/**
 * One linked WhatsApp account: its own socket, auth folder, logs and policy.
 *
 * Emits: 'status' (text), 'state' (AccountState), 'qr' (raw QR string),
 * 'message' (StoredMessage, incoming live only), 'chat-updated' (chat JID, any change),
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
	readonly messages = new Map<string, StoredMessage[]>() // chat -> messages
	readonly held = new Map<string, StoredMessage[]>()
	readonly knownContacts = new Set<string>()
	readonly chatNames = new Map<string, string>()
	/** Address-book and WhatsApp contacts, keyed by their best JID. */
	readonly contacts = new Map<string, ContactInfo>()
	private stopped = false
	private retry = 0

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

	/** Is this account's login saved on disk? */
	get isLinked() {
		return fs.existsSync(path.join(this.dir, 'auth', 'creds.json'))
	}

	// ---------- persistence (JSONL logs; SQLite in Stage 3) ----------

	private restore() {
		const reads = new Set(this.log.read<{ ids: string[] }>('local-reads').flatMap(r => r.ids))
		const released = new Set(this.log.read<{ ids: string[] }>('released').flatMap(r => r.ids))
		const load = (stream: 'messages' | 'held') => {
			for (const m of this.log.read<StoredMessage>(stream)) {
				if (!m.chat || !m.id) continue
				// Entries from before keys were logged can't get receipts; treat them as already read.
				m.readLocally = m.fromMe || !m.key || reads.has(m.id)
				const bucket = stream === 'held' && !released.has(m.id) ? this.held : this.messages
				this.insert(bucket, m)
			}
		}
		load('messages')
		load('held')
		try {
			const names = JSON.parse(fs.readFileSync(path.join(this.dir, 'names.json'), 'utf8')) as Record<string, string>
			for (const [j, n] of Object.entries(names)) this.chatNames.set(j, n)
		} catch {}
		try {
			const list = JSON.parse(fs.readFileSync(path.join(this.dir, 'contacts.json'), 'utf8')) as ContactInfo[]
			for (const c of list) {
				this.contacts.set(c.jid, c)
				for (const j of [c.jid, c.lid]) if (j) this.knownContacts.add(j)
				if (c.lid && c.phone) this.lidToPn.set(c.lid, `${c.phone}@s.whatsapp.net`)
			}
		} catch {}
	}

	/** Merge contacts from history sync, settings sync or live updates. */
	upsertContacts(list: Partial<Contact>[]) {
		let changed = false
		for (const c of list) {
			if (!c.id) continue
			const id = jidNormalizedUser(c.id)
			if (isJidGroup(id) || id.endsWith('@broadcast') || id.endsWith('@newsletter')) continue
			const lid = c.lid ? jidNormalizedUser(c.lid) : isLidUser(id) ? id : undefined
			const pnJid = c.phoneNumber ? jidNormalizedUser(c.phoneNumber) : id.endsWith('@s.whatsapp.net') ? id : lid && this.lidToPn.get(lid)
			if (lid && pnJid) this.lidToPn.set(lid, pnJid)
			const key = pnJid ?? id
			// The same person may already be stored under their LID.
			const prev = this.contacts.get(key) ?? (lid ? this.contacts.get(lid) : undefined)
			if (prev && prev.jid !== key) this.contacts.delete(prev.jid)
			const next: ContactInfo = {
				jid: key,
				lid: lid ?? prev?.lid,
				phone: pnJid?.split('@')[0] ?? prev?.phone,
				name: c.name || prev?.name,
				notify: c.notify || c.verifiedName || prev?.notify
			}
			if (JSON.stringify(prev) === JSON.stringify(next)) continue
			this.contacts.set(key, next)
			changed = true
			for (const j of [key, lid]) if (j) this.knownContacts.add(j)
			// A saved name always wins; a self-chosen name only fills gaps.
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

	/** Ask WhatsApp to resend address-book names and other settings. */
	async syncContacts() {
		if (!this.sock || this.state !== 'open') throw new Error(`${this.id} is not connected.`)
		const before = this.contacts.size
		await this.sock.resyncAppState(ALL_WA_PATCH_NAMES, true)
		return { before, after: this.contacts.size }
	}

	/** Insert unless already present (reconnects can replay messages). Returns false for duplicates. */
	private insert(bucket: Map<string, StoredMessage[]>, m: StoredMessage) {
		const list = bucket.get(m.chat) ?? []
		if (list.some(x => x.id === m.id) || (bucket === this.messages ? this.held : this.messages).get(m.chat)?.some(x => x.id === m.id))
			return false
		list.push(m)
		if (list.length > 1 && list[list.length - 2].ts > m.ts) list.sort((a, b) => a.ts - b.ts)
		bucket.set(m.chat, list)
		return true
	}

	private saveTimer?: NodeJS.Timeout
	setName(jid: string, name: string) {
		if (!name || this.chatNames.get(jid) === name) return
		this.chatNames.set(jid, name)
		this.saveSoon()
	}

	private saveSoon() {
		clearTimeout(this.saveTimer)
		this.saveTimer = setTimeout(() => {
			fs.mkdirSync(this.dir, { recursive: true })
			fs.writeFileSync(path.join(this.dir, 'names.json'), JSON.stringify(Object.fromEntries(this.chatNames)))
			fs.writeFileSync(path.join(this.dir, 'contacts.json'), JSON.stringify([...this.contacts.values()]))
		}, 1500)
	}

	get policy() {
		return this.getPolicy()
	}

	async connect() {
		this.stopped = false
		this.state = 'connecting'
		const { state, saveCreds } = await useMultiFileAuthState(path.join(DATA_DIR, 'accounts', this.id, 'auth'))
		const logger = pino(
			{ level: process.env.LOG_LEVEL ?? 'info' },
			pino.destination({ dest: path.join(DATA_DIR, 'accounts', this.id, 'baileys.log'), mkdir: true, sync: false })
		)

		const sock = makeWASocket({
			auth: state,
			logger,
			browser: Browsers.windows('Desktop'),
			// Do not announce "online" just because the client connected.
			markOnlineOnConnect: false,
			syncFullHistory: false
		})
		this.sock = sock
		this.installReceiptGate(sock)

		sock.ev.on('creds.update', saveCreds)

		sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
			if (qr) {
				this.state = 'qr'
				this.emit('status', `scan this QR in WhatsApp > Linked devices > Link a device`)
				this.emit('qr', qr)
			}
			if (connection === 'open') {
				this.state = 'open'
				this.retry = 0
				this.emit('status', `connected as ${sock.user?.id}`)
			}
			if (connection === 'close') {
				const code = (lastDisconnect?.error as any)?.output?.statusCode
				// Never finished linking and the QR codes expired: stop instead of printing QR codes forever.
				if (!state.creds.me && !this.stopped) {
					this.state = 'closed'
					this.stopped = true
					this.emit('status', `QR codes expired before this account was linked. Type \`add ${this.id}\` to try again, or \`forget ${this.id}\` to remove it.`)
					return
				}
				if (code === DisconnectReason.loggedOut) {
					this.state = 'logged-out'
					this.stopped = true
					// The old keys are useless now; clear them so `add <name>` shows a fresh QR.
					fs.rmSync(path.join(DATA_DIR, 'accounts', this.id, 'auth'), { recursive: true, force: true })
					const why = (lastDisconnect?.error as any)?.data?.tag === 'conflict' || String(lastDisconnect?.error).includes('conflict')
						? 'the device was removed from WhatsApp > Linked devices (by the phone or by WhatsApp)'
						: 'WhatsApp ended the session'
					this.emit('status', `unlinked: ${why}. Type \`add ${this.id}\` to link again, or \`forget ${this.id}\` to remove it.`)
					return
				}
				this.state = 'closed'
				if (this.stopped) return
				const delay = Math.min(30_000, 1000 * 2 ** this.retry++)
				this.emit('status', `disconnected (${code ?? 'unknown'}), reconnecting in ${delay / 1000}s`)
				setTimeout(() => this.connect().catch(e => this.emit('status', `reconnect failed: ${e}`)), delay)
			}
		})

		sock.ev.on('contacts.upsert', contacts => this.upsertContacts(contacts))
		sock.ev.on('contacts.update', contacts => this.upsertContacts(contacts))

		// Sent once, right after linking: recent chats, contacts and messages.
		sock.ev.on('messaging-history.set', async ({ chats, contacts, messages, lidPnMappings }) => {
			for (const m of lidPnMappings ?? []) if (m.lid && m.pn) this.lidToPn.set(jidNormalizedUser(m.lid), jidNormalizedUser(m.pn))
			this.upsertContacts(contacts)
			for (const c of chats) if (c.id && c.name) this.setName(jidNormalizedUser(c.id), c.name)
			for (const m of messages) await this.onMessage(m, false, true)
			// Keep WhatsApp's own unread counts so old chats don't all look unread.
			for (const c of chats) {
				const n = c.unreadCount ?? 0
				const list = c.id ? this.messages.get(c.id) : undefined
				if (!list || n <= 0) continue
				list.filter(m => !m.fromMe).slice(-n).forEach(m => (m.readLocally = false))
				this.emit('chat-updated', c.id)
			}
			this.emit('history', { chats: chats.length, contacts: contacts.length, messages: messages.length })
		})
		sock.ev.on('connection.update', ({ connection }) => {
			// First connection with no contacts yet: fetch address-book names once.
			if (connection === 'open' && this.contacts.size === 0)
				setTimeout(() => this.syncContacts().catch(() => {}), 5000)
		})
		sock.ev.on('chats.upsert', chats => {
			for (const c of chats) if (c.name && c.id) this.setName(jidNormalizedUser(c.id), c.name)
		})
		sock.ev.on('groups.upsert', groups => {
			for (const g of groups) this.setName(g.id, g.subject)
		})

		sock.ev.on('messages.upsert', ({ messages, type }) => {
			for (const m of messages) this.onMessage(m, type === 'notify')
		})

		// Incoming receipts for messages you sent (1:1): status 3 delivered, 4 read, 5 played.
		sock.ev.on('messages.update', updates => {
			for (const { key, update } of updates) {
				if (!key.fromMe || update.status == null || update.status < 2) continue
				this.setStatus(key, update.status)
				if (update.status < 3) continue
				this.log.append('receipts', {
					chat: key.remoteJid,
					messageId: key.id,
					status: ({ 3: 'delivered', 4: 'read', 5: 'played' } as Record<number, string>)[update.status] ?? update.status
				})
			}
		})
		// Per-participant receipts. Receipts from YOUR OWN devices (e.g. you opened the chat on
		// your phone) are not someone else's read receipt; flag them, because they also mean
		// the phone just sent blue ticks to that chat.
		sock.ev.on('message-receipt.update', async receipts => {
			for (const { key, receipt } of receipts) {
				if (this.isMe(receipt.userJid)) {
					if (!key.fromMe && receipt.readTimestamp) {
						this.log.append('self-reads', { chat: key.remoteJid, messageId: key.id })
						this.emit('self-read', key.remoteJid)
					}
					continue
				}
				if (!key.fromMe) continue
				if (receipt.readTimestamp) this.setStatus(key, 4)
				this.log.append('receipts', {
					chat: key.remoteJid,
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
		const m = key.remoteJid && this.messages.get(key.remoteJid)?.find(x => x.id === key.id)
		if (!m) return
		const next = names[Math.min(status, 5)]
		if (names.indexOf(next) > names.indexOf(m.status ?? 'sent') || !m.status) {
			m.status = next
			this.emit('chat-updated', m.chat)
		}
	}

	async disconnect() {
		this.stopped = true
		this.sock?.end(undefined)
		this.state = 'closed'
	}

	// ---------- identity helpers ----------

	private readonly lidToPn = new Map<string, string>()

	isMe(jid?: string | null): boolean {
		if (!jid || !this.sock?.user) return false
		const n = jidNormalizedUser(jid)
		return n === jidNormalizedUser(this.sock.user.id) || (!!this.sock.user.lid && n === jidNormalizedUser(this.sock.user.lid))
	}

	/** Phone number for a JID if we know it (LIDs are mapped through Baileys' LID store). */
	phoneOf(jid: string): string | undefined {
		const pn = isLidUser(jid) ? this.lidToPn.get(jid) : jid.endsWith('@s.whatsapp.net') ? jid : undefined
		return pn?.split('@')[0]
	}

	/** All JIDs (PN and LID forms) we can associate with a user, for policy matching. */
	async identities(...jids: (string | null | undefined)[]): Promise<Set<string>> {
		const out = new Set<string>()
		// A LID paired with its phone-number form (e.g. key.remoteJid + key.remoteJidAlt).
		const given = jids.filter((j): j is string => !!j).map(j => jidNormalizedUser(j))
		const lid = given.find(j => isLidUser(j))
		const pnGiven = given.find(j => j.endsWith('@s.whatsapp.net'))
		if (lid && pnGiven) this.lidToPn.set(lid, pnGiven)
		for (const j of jids) {
			if (!j) continue
			const n = jidNormalizedUser(j)
			out.add(n)
			if (isLidUser(n)) {
				const pn = await this.sock?.signalRepository.lidMapping.getPNForLID(n).catch(() => null)
				if (pn) {
					out.add(jidNormalizedUser(pn))
					this.lidToPn.set(n, jidNormalizedUser(pn))
				}
			} else if (n.endsWith('@s.whatsapp.net')) {
				const lid = await this.sock?.signalRepository.lidMapping.getLIDForPN(n).catch(() => null)
				if (lid) {
					out.add(jidNormalizedUser(lid))
					this.lidToPn.set(jidNormalizedUser(lid), n)
				}
			}
		}
		return out
	}

	private matches(ids: Set<string>, list: string[]) {
		return list.some(j => ids.has(j))
	}

	displayName(jid: string) {
		const pn = this.phoneOf(jid)
		return this.chatNames.get(jid) ?? (pn && this.chatNames.get(`${pn}@s.whatsapp.net`)) ?? pn ?? jid.split('@')[0]
	}

	// ---------- 1 + 5: receipt gate ----------

	/** Is a real read receipt allowed for this message key? Groups only if the group itself is allowlisted. */
	async receiptAllowed(key: WAMessageKey): Promise<boolean> {
		const allow = this.policy.receiptAllowlist
		if (key.remoteJid && isJidGroup(key.remoteJid)) return allow.includes(key.remoteJid)
		const ids = await this.identities(key.remoteJid, key.remoteJidAlt)
		return this.matches(ids, allow)
	}

	/**
	 * Wrap every public path that can send a read/played receipt. Baileys has no internal
	 * code path that sends these on its own (checked in v7.2.3, Socket/messages-send.js and
	 * messages-recv.js), so guarding the public methods covers the whole client.
	 */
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
			const privacy = await sock.fetchPrivacySettings()
			await origSendReceipts(allowed, privacy.readreceipts === 'all' ? 'read' : 'read-self')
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
	}

	/** Mark messages read locally; send a real receipt only if the gate allows it. */
	async markRead(chat: string): Promise<{ local: number; receiptSent: boolean }> {
		const list = this.messages.get(chat) ?? []
		const unread = list.filter(m => !m.fromMe && !m.readLocally)
		unread.forEach(m => (m.readLocally = true))
		if (!unread.length) return { local: 0, receiptSent: false }
		this.log.append('local-reads', { chat, ids: unread.map(m => m.id) })
		this.emit('chat-updated', chat)
		const keys = unread.map(m => m.key).filter(Boolean)
		if (!keys.length || !this.sock || this.state !== 'open') return { local: unread.length, receiptSent: false }
		const allowed = await this.receiptAllowed(keys[0])
		await this.sock.readMessages(keys)
		return { local: unread.length, receiptSent: allowed }
	}

	// ---------- 3a: holding area ----------

	private async onMessage(m: WAMessage, live: boolean, fromHistory = false) {
		const chat = m.key.remoteJid
		if (!chat || chat === 'status@broadcast' || !m.message) return
		// Protocol/sync/reaction-only stanzas are not chat messages.
		const kind = Object.keys(m.message).filter(k => k !== 'messageContextInfo' && k !== 'senderKeyDistributionMessage')
		if (!kind.length || kind.every(k => IGNORED_KINDS.has(k))) return
		const stored: StoredMessage = {
			id: m.key.id!,
			chat,
			sender: m.key.fromMe ? 'me' : (m.key.participant ?? chat),
			fromMe: !!m.key.fromMe,
			pushName: m.pushName ?? undefined,
			text: messageText(m),
			ts: Number(m.messageTimestamp ?? Date.now() / 1000),
			key: m.key,
			// History messages start as read; WhatsApp's unread count is applied afterwards.
			readLocally: !!m.key.fromMe || fromHistory,
			status: m.key.fromMe ? 'sent' : undefined
		}
		if (m.pushName && !isJidGroup(chat) && !m.key.fromMe && !this.chatNames.has(chat)) this.setName(chat, m.pushName)

		const ids = await this.identities(chat, m.key.remoteJidAlt)
		// Hold only applies while study mode is on, and never to your own messages.
		const isHeld = this.policy.studyMode && !stored.fromMe && this.matches(ids, this.policy.holdChats)
		if (!this.insert(isHeld ? this.held : this.messages, stored)) return

		this.log.append(isHeld ? 'held' : 'messages', stored)
		if (!isHeld) this.emit('chat-updated', chat)
		if (live && !stored.fromMe) this.emit(isHeld ? 'held' : 'message', stored)
	}

	/** Move held messages back into the inbox. Returns how many moved. */
	release(chat?: string): number {
		let n = 0
		for (const [c, msgs] of [...this.held]) {
			if (chat && c !== chat) continue
			this.log.append('released', { chat: c, ids: msgs.map(m => m.id) })
			if (!this.messages.has(c)) this.messages.set(c, [])
			this.messages.get(c)!.push(...msgs)
			this.messages.get(c)!.sort((a, b) => a.ts - b.ts)
			n += msgs.length
			this.held.delete(c)
			this.emit('chat-updated', c)
		}
		return n
	}

	// ---------- 2a: call policy ----------

	async decideCall(c: WACallEvent): Promise<{ allowed: boolean; reason: string }> {
		const rule = this.policy.calls
		if (!this.policy.studyMode) return { allowed: true, reason: 'study mode off' }
		if (rule.mode === 'everyone') return { allowed: true, reason: 'everyone allowed' }
		const ids = await this.identities(c.from, c.callerPn)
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
			from: c.callerPn ?? c.from,
			isVideo: !!c.isVideo,
			isGroup: !!c.isGroup,
			date: c.date.toISOString(),
			allowed,
			reason
		}
		this.log.append('calls', { ...attempt, status: 'offer' })
		// Blocked calls are NOT rejected: rejectCall() tells the caller you declined.
		this.emit(allowed ? 'call' : 'blocked-call', attempt)
	}
}

const IGNORED_KINDS = new Set(['protocolMessage', 'reactionMessage', 'pollUpdateMessage', 'keepInChatMessage', 'encReactionMessage'])

export function messageText(m: WAMessage): string {
	const msg = m.message!
	const inner = msg.ephemeralMessage?.message ?? msg.viewOnceMessageV2?.message ?? msg
	return (
		inner.conversation ??
		inner.extendedTextMessage?.text ??
		inner.imageMessage?.caption ??
		inner.videoMessage?.caption ??
		inner.documentMessage?.fileName ??
		(inner.imageMessage ? '[image]' : undefined) ??
		(inner.videoMessage ? '[video]' : undefined) ??
		(inner.audioMessage ? '[voice/audio]' : undefined) ??
		(inner.stickerMessage ? '[sticker]' : undefined) ??
		`[${Object.keys(inner)[0] ?? 'message'}]`
	)
}
