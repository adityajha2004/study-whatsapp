import fs from 'node:fs'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import QRCode from 'qrcode'
import { isJidGroup } from 'baileys'
import { Account, type CallAttempt, type StoredMessage } from '../account.js'
import { DATA_DIR, checkProfile, defaultPolicy, loadPolicy, savePolicy, toJid, type AccountPolicy, type CallMode } from '../policy.js'
import type {
	AccountView,
	CallView,
	ChatView,
	ContactView,
	GroupView,
	HiddenView,
	IncomingCallEvent,
	MessageView,
	PolicyList,
	PolicyView,
	ReceiptView,
	StudySummary
} from '../shared/api.js'

export interface ManagerHooks {
	onNotify?: (title: string, body: string, onClick?: () => void, urgent?: boolean) => void
	isFocused?: () => boolean
}

export class AccountManager extends EventEmitter {
	readonly policy = loadPolicy()
	readonly accounts = new Map<string, Account>()
	private active?: { view: string; acc: string; chat: string }
	private readonly studySession = new Map<string, { since: number; blocked: number }>()
	private readonly lastQr = new Map<string, string>()

	constructor(private hooks: ManagerHooks = {}) {
		super()
	}

	policyFor(id: string): AccountPolicy {
		return (this.policy.accounts[id] ??= defaultPolicy())
	}

	get(id: string): Account {
		const a = this.accounts.get(id)
		if (!a) throw new Error(`No account "${id}"`)
		return a
	}

	private push(event: string, payload: unknown) {
		this.emit('ui-event', { event, payload })
	}

	private refresh(acc: string, chat?: string) {
		this.push('refresh', { acc, chat })
	}

	private toast(acc: string, text: string, level: 'info' | 'warn' = 'info') {
		this.push('toast', { acc, text, level })
	}

	/** Load previously saved accounts and stagger connections to minimize ban risk. */
	bootSavedAccounts() {
		const accDir = path.join(DATA_DIR, 'accounts')
		if (!fs.existsSync(accDir)) return
		const ids = fs
			.readdirSync(accDir)
			.filter(id => fs.statSync(path.join(accDir, id)).isDirectory())
		ids.forEach((id, idx) => {
			const linked = fs.existsSync(path.join(accDir, id, 'auth', 'creds.json'))
			let acc: Account
			try {
				acc = this.registerAccount(id, false)
			} catch (e) {
				console.warn('Skipped an account that could not be loaded', id, String(e))
				return
			}
			if (linked && this.policyFor(id).keepOnline) {
				setTimeout(() => {
					if (this.accounts.get(id) === acc && acc.state === 'closed') acc.connect().catch(e => this.toast(id, `failed to start: ${e}`, 'warn'))
				}, idx * 1500)
			}
		})
	}

	registerAccount(id: string, connect = true): Account {
		if (this.accounts.has(id)) return this.accounts.get(id)!
		checkProfile(id, this.accounts.keys())
		this.policyFor(id)
		savePolicy(this.policy)
		const acc = new Account(id, () => this.policyFor(id))
		if (acc.policy.studyMode) this.studySession.set(id, { since: Date.now(), blocked: 0 })

		acc.on('state', (s: string) => {
			this.refresh(id)
			if (s === 'open' || s === 'closed' || s === 'logged-out') {
				this.lastQr.delete(id)
				this.push('qr', { acc: id, dataUrl: null })
			}
		})
		acc.on('status', (s: string) => {
			if (s.startsWith('scan this QR')) return
			this.toast(id, s, /unlinked|expired|failed/.test(s) ? 'warn' : 'info')
		})
		acc.on('qr', async (qr: string) => {
			try {
				const dataUrl = await QRCode.toDataURL(qr, { margin: 2, width: 264, color: { dark: '#111b21', light: '#ffffff' } })
				this.lastQr.set(id, dataUrl)
				this.push('qr', { acc: id, dataUrl })
			} catch (e) {
				this.toast(id, `could not draw the QR code: ${e}`, 'warn')
			}
		})
		acc.on('contacts-updated', () => this.refresh(id))
		acc.on('groups-updated', () => this.refresh(id))
		acc.on('history', (h: { chats: number; contacts: number; groups: number; messages: number }) => {
			const msgPart = h.messages ? ` and ${h.messages} messages` : ''
			this.toast(id, `Synced ${h.contacts} contacts and ${h.groups} groups${msgPart}.`)
		})
		acc.on('chat-updated', (chat: string) => this.refresh(id, chat || undefined))

		acc.on('message', (m: StoredMessage) => {
			if (this.active?.acc === id && acc.canonicalJid(this.active.chat) === m.chat && (this.hooks.isFocused?.() ?? true)) return
			if (!acc.listed(acc.policy.notifyChats, m.chat) || !acc.visible(m)) return
			const chatName = acc.displayName(m.chat)
			const who = isJidGroup(m.chat) ? `${m.pushName ?? acc.displayName(m.sender)} @ ${chatName}` : chatName
			const title = who + ' · ' + id
			const body = m.isViewOnce || m.expiresAt ? 'New message' : m.text.slice(0, 140)
			if (this.hooks.onNotify) this.hooks.onNotify(title, body, () => this.push('open-chat', { acc: id, chat: m.chat }))
			else this.push('notification', { acc: id, chat: m.chat, title, body })
		})
		acc.on('held', () => this.refresh(id))
		acc.on('call', (a: CallAttempt) => {
			const name = acc.displayName(a.from)
			const callEvt: IncomingCallEvent = {
				acc: id,
				callId: a.callId,
				from: a.from,
				name,
				isVideo: a.isVideo,
				isGroup: a.isGroup,
				reason: a.reason
			}
			this.push('incoming-call', callEvt)
			this.hooks.onNotify?.(
				`Incoming ${a.isVideo ? 'Video' : 'Voice'} Call · ${id}`,
				`${name} is calling. Answer on your phone or WhatsApp Desktop.`,
				undefined,
				true
			)
		})
		acc.on('blocked-call', () => {
			const s = this.studySession.get(id)
			if (s) s.blocked++
			this.refresh(id)
		})
		acc.on('self-read', (chat: string) =>
			this.toast(id, `Your phone or another device sent a read receipt in ${acc.displayName(chat)}.`, 'warn')
		)

		this.accounts.set(id, acc)
		if (connect) acc.connect().catch(e => this.toast(id, `failed to start: ${e}`, 'warn'))
		return acc
	}

	async shutdown() {
		for (const a of this.accounts.values()) {
			await a.disconnect()
		}
	}

	getCurrentQr(id: string): string | null {
		return this.lastQr.get(id) ?? null
	}

	// ---------- views ----------

	accountView(a: Account): AccountView {
		let unread = 0
		let hiddenCount = 0
		for (const list of a.messages.values()) for (const m of list) {
			if (m.hiddenLocal) continue
			if (a.visible(m)) unread += Number(!m.readLocally)
			else if (!m.fromMe) hiddenCount++
		}
		return {
			id: a.id,
			picture: a.policy.picture,
			state: a.state,
			me: a.sock?.user?.id?.split(':')[0].split('@')[0],
			studyMode: a.policy.studyMode,
			heldCount: [...a.held.values()].reduce((n, m) => n + m.filter(x => a.visible(x)).length, 0),
			blockedCallsSinceStudy: this.studySession.get(a.id)?.blocked ?? 0,
			unread,
			hiddenCount,
			contactCount: a.contacts.size,
			groupCount: a.groups.size
		}
	}

	async chatView(a: Account, rawJid: string): Promise<ChatView> {
		const jid = a.canonicalJid(rawJid)
		const msgs = (a.messages.get(jid) ?? []).filter(m => a.visible(m))
		const held = (a.held.get(jid) ?? []).filter(m => a.visible(m))
		const last = msgs[msgs.length - 1]
		const meta = a.knownChats.get(jid)
		const group = a.groups.get(jid)
		const isGroup = !!isJidGroup(jid)
		let lastText = ''
		if (!msgs.length && held.length) {
			lastText = `${held.length} held message(s)`
		} else if (last) {
			const prefix = last.isDeleted ? '[Deleted] ' : last.isViewOnce ? '[One-time] ' : ''
			lastText = prefix + (last.text || last.media?.originalName || last.media?.kind || 'Message')
		} else if (isGroup) {
			lastText = group?.participantCount ? `Group · ${group.participantCount} participants` : 'Group'
		}
		return {
			jid,
			name: a.displayName(jid),
			phone: isGroup ? undefined : a.phoneOf(jid),
			isGroup,
			participantCount: group?.participantCount,
			lastText,
			lastTs: last?.ts ?? meta?.lastTs ?? 0,
			unread: msgs.filter(m => !m.readLocally).length,
			held: held.length,
			receipts: a.listed(a.policy.receiptAllowlist, jid),
			callRings: !a.policy.studyMode || a.policy.calls.mode === 'everyone' || (a.policy.calls.mode === 'blocklist'
				? !a.listed(a.policy.calls.blocklist, jid)
				: a.listed(a.policy.calls.allowlist, jid) || (a.policy.calls.allowUnknown && !a.contacts.get(jid)?.name)),
			callsAllowed: a.listed(a.policy.calls.allowlist, jid),
			callsBlocked: a.listed(a.policy.calls.blocklist, jid),
			hold: a.listed(a.policy.holdChats, jid),
			notify: a.listed(a.policy.notifyChats, jid),
			minutes: a.timerMinutes(jid)
		}
	}

	async chatViews(a: Account): Promise<ChatView[]> {
		const jids = new Set<string>([
			...a.messages.keys(),
			...a.held.keys(),
			...a.knownChats.keys(),
			...a.groups.keys()
		])
		const list = await Promise.all([...jids].filter(j => !a.isMe(j)).map(jid => this.chatView(a, jid)))
		return list.filter(c => c.lastText || c.held || !(a.messages.get(c.jid)?.length || a.held.get(c.jid)?.length))
			.sort((x, y) => y.lastTs - x.lastTs || x.name.localeCompare(y.name))
	}

	contactViews(a: Account): ContactView[] {
		return [...a.contacts.values()]
			.filter(c => !a.isMe(c.jid))
			.map(c => ({
				jid: c.jid,
				name: c.name || c.notify || a.displayName(c.jid),
				phone: c.phone,
				notify: c.name && c.notify && c.notify !== c.name ? c.notify : undefined,
				saved: !!c.name,
				hasChatHistory: !!(c.hasChatHistory || a.knownChats.has(c.jid) || a.messages.has(c.jid))
			}))
			.sort((x, y) => Number(y.hasChatHistory) - Number(x.hasChatHistory) || Number(y.saved) - Number(x.saved) || x.name.localeCompare(y.name))
	}

	groupViews(a: Account): GroupView[] {
		return [...a.groups.values()]
			.map(g => {
				const msgs = (a.messages.get(g.jid) ?? []).filter(m => a.visible(m))
				const lastTs = msgs[msgs.length - 1]?.ts ?? a.knownChats.get(g.jid)?.lastTs ?? 0
				return {
					jid: g.jid,
					name: g.subject || a.displayName(g.jid),
					participantCount: g.participantCount,
					lastTs,
					unread: msgs.filter(m => !m.readLocally).length
				}
			})
			.sort((x, y) => y.lastTs - x.lastTs || x.name.localeCompare(y.name))
	}

	/** Messages the promotions filter keeps out of the chats, newest first. */
	hiddenViews(a: Account): HiddenView[] {
		return [...a.messages.values()].flat()
			.filter(m => !m.fromMe && !m.hiddenLocal && !a.visible(m))
			.sort((x, y) => y.ts - x.ts)
			.slice(0, 200)
			.map(m => ({ name: a.displayName(m.chat), text: m.text, ts: m.ts }))
	}

	messageView(a: Account, m: StoredMessage): MessageView {
		const reactionCounts = new Map<string, number>()
		if (m.reactions) {
			for (const emoji of Object.values(m.reactions)) {
				if (!emoji) continue
				reactionCounts.set(emoji, (reactionCounts.get(emoji) ?? 0) + 1)
			}
		}
		return {
			id: m.id,
			fromMe: m.fromMe,
			sender: m.sender,
			senderName: m.fromMe ? 'You' : (m.pushName ?? a.displayName(m.sender)),
			text: m.text,
			ts: m.ts,
			readLocally: m.readLocally,
			status: m.status,
			expiresAt: m.readAt && m.readDelay ? Math.min(m.expiresAt ?? Infinity, m.readAt + m.readDelay) : m.expiresAt,
			readDelay: m.readDelay,
			edited: m.edited,
			canEdit: m.fromMe && !m.isDeleted && !m.mediaRemoved && !m.isViewOnce && !m.media && !m.forwardBody && !m.unsupported && !m.unavailable,
			canForward: !m.unsupported && !m.unavailable && !m.previewOnly && !m.mediaRemoved,
			deleteOnRead: m.deleteOnRead,
			previewOnly: m.previewOnly,
			...(m.media
				? {
						media: {
							kind: m.media.kind,
							url: `/api/media/${encodeURIComponent(a.id)}/${encodeURIComponent(m.media.fileName)}`,
							mimetype: m.media.mimetype,
							originalName: m.media.originalName,
							size: m.media.size,
							ptt: m.media.ptt
						}
					}
				: {}),
			...(m.isViewOnce ? { isViewOnce: true } : {}),
			...(m.isDeleted ? { isDeleted: true, deletedAt: m.deletedAt } : {}),
			...(m.mediaRemoved || m.unavailable ? { mediaRemoved: true } : {}),
			...(reactionCounts.size
				? { reactions: [...reactionCounts.entries()].map(([emoji, count]) => ({ emoji, count })) }
				: {}),
			...(m.quoted ? { quoted: m.quoted } : {})
		}
	}

	policyView(a: Account): PolicyView {
		const named = (list: string[]) => {
			// Deduplicate by canonical JID so two contacts with identical names don't collide.
			const seen = new Map<string, { jid: string; name: string }>()
			for (const jid of list) {
				const canon = a.canonicalJid(jid)
				if (!seen.has(canon)) seen.set(canon, { jid: canon, name: a.displayName(canon) })
			}
			return [...seen.values()]
		}
		const p = a.policy
		return {
			studyMode: p.studyMode,
			callMode: p.calls.mode,
			allowUnknown: p.calls.allowUnknown,
			hidePromotions: p.hidePromotions,
			receiptAllowlist: named(p.receiptAllowlist),
			callAllowlist: named(p.calls.allowlist),
			callBlocklist: named(p.calls.blocklist),
			holdChats: named(p.holdChats)
		}
	}

	// ---------- actions ----------

	listAccounts(): AccountView[] {
		return [...this.accounts.values()].map(a => this.accountView(a))
	}

	async addAccount(id: string) {
		if (!/^[\w-]{1,32}$/.test(id)) throw new Error('Use letters, digits, - or _ for the account name.')
		const existing = this.accounts.get(id)
		if (existing) {
			if (existing.state === 'closed' || existing.state === 'logged-out') await existing.connect(true)
			return
		}
		this.registerAccount(id, true)
	}

	async relink(id: string) {
		await this.get(id).connect(true)
	}

	async logout(id: string) {
		await this.get(id).logout()
		this.refresh(id)
	}

	async forget(id: string) {
		// The id becomes a folder path that is deleted below: only accept known, well-formed account names.
		const a = /^[\w-]{1,32}$/.test(id) ? this.accounts.get(id) : undefined
		if (!a) throw new Error(`No account "${id}"`)
		if (a.state === 'open') throw new Error(`"${id}" is still linked. Unlink it first.`)
		checkProfile(id, this.accounts.keys())
		await a.disconnect()
		this.accounts.delete(id)
		if (this.active?.acc === id) this.active = undefined
		delete this.policy.accounts[id]
		savePolicy(this.policy)
		fs.rmSync(path.join(DATA_DIR, 'accounts', id), { recursive: true, force: true })
		this.refresh(id)
	}

	getMessages(acc: string, chat: string, limit = 400): MessageView[] {
		const a = this.get(acc)
		const canon = a.canonicalJid(chat)
		return (a.messages.get(canon) ?? []).filter(m => a.visible(m)).slice(Number.isSafeInteger(limit) && limit > 0 ? -limit : -400).map(m => this.messageView(a, m))
	}

	setFocus(view: string, acc?: string, chat?: string) {
		if (acc && chat && this.accounts.has(acc)) this.active = { view, acc, chat }
		else if (!view || this.active?.view === view) this.active = undefined
	}

	async visibleMessages(acc: string, chat: string, ids: string[]) {
		if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string')) throw new Error('Invalid message list.')
		if (this.hooks.isFocused && !this.hooks.isFocused()) return
		return this.get(acc).markRead(chat, new Set(ids))
	}

	testAlert() {
		if (!this.hooks.onNotify) throw new Error('Use browser notifications here.')
		this.hooks.onNotify('WhatsApp X', 'Your test alert arrived.')
	}

	async send(acc: string, chat: string, text: string, replyToId?: string, once = false) {
		await this.get(acc).sendText(chat, text, replyToId, false, once)
	}

	async sendMedia(
		acc: string,
		chat: string,
		buffer: Buffer,
		opts: { fileName: string; mimetype: string; caption?: string; replyToId?: string; viewOnce?: boolean; deleteOnRead?: boolean }
	) {
		return this.get(acc).sendMedia(chat, buffer, opts)
	}

	resolveChat(_acc: string, input: string): string {
		return toJid(input)
	}

	async setListed(acc: string, list: PolicyList, chat: string, on: boolean) {
		const a = this.get(acc)
		const target = {
			receipt: a.policy.receiptAllowlist, 'call-allow': a.policy.calls.allowlist,
			'call-block': a.policy.calls.blocklist, hold: a.policy.holdChats, notify: a.policy.notifyChats
		}[list]
		if (!Array.isArray(target) || typeof on !== 'boolean') throw new Error('Invalid chat setting.')
		const ids = isJidGroup(chat) ? new Set([a.canonicalJid(chat)]) : await a.identities(chat)
		for (const j of ids) {
			const i = target.indexOf(j)
			if (on && i < 0) target.push(j)
			if (!on && i >= 0) target.splice(i, 1)
		}
		savePolicy(this.policy)
		this.refresh(acc, a.canonicalJid(chat))
	}

	setCallMode(acc: string, mode: CallMode) {
		const valid: CallMode = mode === 'allowlist' || mode === 'blocklist' ? mode : 'everyone'
		this.get(acc).policy.calls.mode = valid
		savePolicy(this.policy)
		this.refresh(acc)
	}

	setAllowUnknown(acc: string, on: boolean) {
		this.get(acc).policy.calls.allowUnknown = !!on
		savePolicy(this.policy)
		this.refresh(acc)
	}

	setPromotions(acc: string, hide: boolean) {
		if (typeof hide !== 'boolean') throw new Error('Invalid filter setting.')
		this.get(acc).policy.hidePromotions = hide
		savePolicy(this.policy)
		this.refresh(acc)
	}

	setPicture(acc: string, picture: string | null) {
		if (picture !== null && !(typeof picture === 'string' && picture.length <= 100_000 && /^data:image\/(?:png|webp);base64,[A-Za-z0-9+/]+=*$/.test(picture))) {
			throw new Error('Invalid picture.')
		}
		this.get(acc).policy.picture = picture ?? undefined
		savePolicy(this.policy)
		this.refresh(acc)
	}

	setTimer(acc: string, chat: string, minutes: number) {
		if (!Number.isFinite(minutes) || (minutes !== 0 && minutes < 0.5) || Date.now() + minutes * 60_000 > 8.64e15) {
			throw new Error('Enter at least 0.5 minutes, or 0 to turn off.')
		}
		const a = this.get(acc)
		const jid = a.canonicalJid(chat)
		if (!jid || !/^(?:\d+(?:-\d+)?)@(?:s\.whatsapp\.net|lid|g\.us)$/.test(jid)) throw new Error('Invalid chat.')
		const since = Math.floor(Date.now() / 1000) * 1000
		const rules = a.policy.timers[jid] ??= a.policy.timers[a.contacts.get(jid)?.lid ?? ''] ?? []
		if (rules.at(-1)?.minutes === minutes) return
		rules.push({ since, minutes })
		savePolicy(this.policy)
		this.refresh(acc, jid)
	}

	setStudy(acc: string, on: boolean): StudySummary | null {
		const a = this.get(acc)
		a.policy.studyMode = !!on
		savePolicy(this.policy)
		let summary: StudySummary | null = null
		if (on) {
			this.studySession.set(acc, { since: Date.now(), blocked: 0 })
		} else {
			const s = this.studySession.get(acc)
			summary = {
				released: a.release(),
				blockedCalls: s?.blocked ?? 0,
				minutes: s ? Math.round((Date.now() - s.since) / 60000) : 0
			}
			this.studySession.delete(acc)
		}
		this.refresh(acc)
		return summary
	}

	getCalls(acc: string): CallView[] {
		const a = this.get(acc)
		return a.log
			.read('calls')
			.filter(c => c.status === 'offer')
			.slice(-200)
			.reverse()
			.map(c => ({
				callId: c.callId ?? '',
				date: c.date,
				from: c.from,
				name: a.displayName(c.from),
				isVideo: !!c.isVideo,
				isGroup: !!c.isGroup,
				allowed: !!c.allowed,
				reason: c.reason ?? ''
			}))
	}

	getReceipts(acc: string): ReceiptView[] {
		const a = this.get(acc)
		const text = (chat: string, id: string) => a.messages.get(a.canonicalJid(chat))?.find(m => m.id === id && a.visible(m))?.text
		return a.log
			.read('receipts')
			.slice(-200)
			.reverse()
			.map(r => ({
				at: r.at,
				chat: r.chat,
				name: a.displayName(r.user ?? r.chat),
				status: r.status,
				messageId: r.messageId,
				text: text(r.chat, r.messageId)
			}))
	}

	release(acc: string, chat?: string): number {
		const n = this.get(acc).release(chat)
		this.refresh(acc)
		return n
	}
}
