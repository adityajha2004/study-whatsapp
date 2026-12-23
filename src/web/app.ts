import type {
	AccountView,
	CallMode,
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

// ---------- HTTP + SSE transport (works identically in Browser and Electron) ----------

async function call<T>(method: string, ...args: unknown[]): Promise<T> {
	const res = await fetch(`/api/${method}`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ args }),
		// Lets the last setFocus(false) still reach the server while the tab is closing.
		keepalive: method === 'setFocus'
	})
	const json = (await res.json()) as { ok: boolean; data?: T; error?: string }
	if (!res.ok || !json.ok) throw new Error(json.error || `Request failed (${res.status})`)
	return json.data as T
}

const api = {
	accounts: () => call<AccountView[]>('accounts'),
	addAccount: (id: string) => call<void>('addAccount', id),
	relink: (id: string) => call<void>('relink', id),
	logout: (id: string) => call<void>('logout', id),
	forget: (id: string) => call<void>('forget', id),
	currentQr: (id: string) => call<string | null>('currentQr', id),
	chats: (acc: string) => call<ChatView[]>('chats', acc),
	chat: (acc: string, jid: string) => call<ChatView>('chat', acc, jid),
	contacts: (acc: string) => call<ContactView[]>('contacts', acc),
	groups: (acc: string) => call<GroupView[]>('groups', acc),
	hidden: (acc: string) => call<HiddenView[]>('hidden', acc),
	syncContacts: (acc: string) => call<{ before: number; after: number }>('syncContacts', acc),
	syncGroups: (acc: string) => call<{ before: number; after: number }>('syncGroups', acc),
	messages: (acc: string, chat: string, limit: number) => call<MessageView[]>('messages', acc, chat, limit),
	setFocus: (view: string, acc?: string, chat?: string) => call<void>('setFocus', view, acc, chat),
	visible: (acc: string, chat: string, ids: string[]) => call<void>('visibleMessages', acc, chat, ids),
	send: (acc: string, chat: string, text: string, replyToId?: string, once = false) => call<void>('send', acc, chat, text, replyToId, once),
	edit: (acc: string, chat: string, id: string, text: string) => call<void>('editMessage', acc, chat, id, text),
	hide: (acc: string, chat: string, id: string) => call<void>('hideLocal', acc, chat, id),
	groupReads: (acc: string, chat: string, id: string) => call<{ read: string[]; waiting: string[] }>('groupReads', acc, chat, id),
	sendMedia: async (acc: string, chat: string, file: File, caption?: string, replyToId?: string, mode: 'normal' | 'once' | 'read' = 'normal') => {
		// Metadata goes in the body (JSON, then the file bytes), never in headers: a long caption would
		// overflow the server's header size limit.
		const meta = new TextEncoder().encode(
			JSON.stringify({
				acc,
				chat,
				viewOnce: mode === 'once',
				deleteOnRead: mode === 'read',
				fileName: file.name || 'file',
				mimetype: file.type || 'application/octet-stream',
				...(caption ? { caption } : {}),
				...(replyToId ? { replyTo: replyToId } : {})
			})
		)
		const res = await fetch('/api/send-media', {
			method: 'POST',
			headers: { 'Content-Type': 'application/octet-stream', 'X-Meta-Length': String(meta.byteLength) },
			body: new Blob([meta, file])
		})
		// Error responses (e.g. from a proxy or the HTTP layer) may not be JSON.
		const json = (await res.json().catch(() => null)) as { ok: boolean; data?: { captionSent: boolean }; error?: string } | null
		if (!res.ok || !json?.ok) throw new Error(json?.error || `Upload failed (${res.status} ${res.statusText})`)
		return json.data ?? { captionSent: true }
	},
	resolveChat: (acc: string, input: string) => call<string>('resolveChat', acc, input),
	policy: (acc: string) => call<PolicyView>('policy', acc),
	setListed: (acc: string, list: PolicyList, chat: string, on: boolean) => call<void>('setListed', acc, list, chat, on),
	setCallMode: (acc: string, mode: CallMode) => call<void>('setCallMode', acc, mode),
	setAllowUnknown: (acc: string, on: boolean) => call<void>('setAllowUnknown', acc, on),
	setPromotions: (acc: string, on: boolean) => call<void>('setPromotions', acc, on),
	setPicture: (acc: string, picture: string | null) => call<void>('setPicture', acc, picture),
	setTimer: (acc: string, chat: string, minutes: number) => call<void>('setTimer', acc, chat, minutes),
	forward: (acc: string, chat: string, id: string, to: string) => call<void>('forward', acc, chat, id, to),
	deleteMessage: (acc: string, chat: string, id: string) => call<void>('deleteMessage', acc, chat, id),
	setStudy: (acc: string, on: boolean) => call<StudySummary | null>('setStudy', acc, on),
	calls: (acc: string) => call<CallView[]>('calls', acc),
	receipts: (acc: string) => call<ReceiptView[]>('receipts', acc),
	release: (acc: string, chat?: string) => call<number>('release', acc, chat)
}

// ---------- safe text-only DOM helper ----------

type Child = Node | string | number | null | undefined | false
function h<K extends keyof HTMLElementTagNameMap>(
	tag: K,
	props: Record<string, any> = {},
	...children: (Child | Child[])[]
): HTMLElementTagNameMap[K] {
	const el = document.createElement(tag)
	for (const [k, v] of Object.entries(props)) {
		if (v == null || v === false) continue
		if (k.startsWith('on')) el.addEventListener(k.slice(2).toLowerCase(), v)
		else if (k === 'class') el.className = v
		else if (k in el && k !== 'list') (el as any)[k] = v
		else el.setAttribute(k, String(v))
	}
	for (const c of children.flat()) {
		if (c == null || c === false) continue
		el.append(c instanceof Node ? c : String(c))
	}
	return el
}
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T

// ---------- state ----------

let accounts: AccountView[] = []
let current: string | null = localStorage.getItem('account')
let openChat: string | null = null
let chatRenderVersion = 0
let lastRenderedChatKey: string | null = null
let chats: ChatView[] = []
let contacts: ContactView[] = []
let groups: GroupView[] = []
let tab: 'all' | 'unread' | 'contacts' | 'groups' = 'all'
let filter = ''
let syncing = false
let panel: null | 'calls' | 'receipts' | 'held' | 'hidden' | 'settings' = null
let qrFor: string | null = null
let callModeCache: CallMode = 'blocklist'
let sidebarVersion = 0
let pageSize = 400
const drafts = new Map<string, { text: string; mode: typeof sendMode; file: File | null }>()
let replyTarget: { id: string; senderName: string; text: string } | null = null
const sending = new Set<string>()
let pendingFile: File | null = null
let pendingFilePreviewUrl: string | null = null

const QUICK_EMOJIS = ['👍', '❤️', '😂', '😮', '😢', '🙏', '🔥', '✅', '📚', '🎉', '👌', '🤝']
const AVATAR_COLORS = ['#00a884', '#25d366', '#34b7f1', '#6b7cff', '#d65db1', '#ff8066', '#e69f00', '#008069']

const cur = () => accounts.find(a => a.id === current)
const draftKey = () => (current && openChat ? `${current}|${openChat}` : '')

function avatarColor(seed: string): string {
	let hash = 0
	for (let i = 0; i < seed.length; i++) hash = (hash * 31 + seed.charCodeAt(i)) | 0
	return AVATAR_COLORS[Math.abs(hash) % AVATAR_COLORS.length]
}

const initials = (s: string) =>
	[...s.replace(/[^\p{L}\p{N} ]/gu, '').trim()].slice(0, 2).join('').toUpperCase() || s.slice(0, 2).toUpperCase()

function fmtTime(ts: number) {
	if (!ts) return ''
	const d = new Date(ts * 1000)
	const today = new Date()
	return d.toDateString() === today.toDateString()
		? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
		: d.toLocaleDateString([], { day: 'numeric', month: 'short' })
}

function fmtSize(bytes?: number) {
	if (!bytes) return ''
	if (bytes < 1024) return `${bytes} B`
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** Safely turn http(s):// and www. URLs into clickable <a> nodes with zero innerHTML. */
function linkifyText(text: string): (Node | string)[] {
	const re = /(https?:\/\/[^\s<>()]+|www\.[^\s<>()]+)/gi
	const nodes: (Node | string)[] = []
	let last = 0
	for (const match of text.matchAll(re)) {
		const raw = match[0]
		const idx = match.index ?? 0
		if (idx > last) nodes.push(text.slice(last, idx))
		// Strip trailing sentence punctuation from URLs.
		let clean = raw
		let trail = ''
		while (clean.length > 1 && /[.,!?;:)\]]$/.test(clean)) {
			trail = clean.slice(-1) + trail
			clean = clean.slice(0, -1)
		}
		const href = /^https?:\/\//i.test(clean) ? clean : `https://${clean}`
		try {
			const parsed = new URL(href)
			if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
				nodes.push(h('a', { class: 'msg-link', href: parsed.href, target: '_blank', rel: 'noopener noreferrer' }, clean))
			} else {
				nodes.push(clean)
			}
		} catch {
			nodes.push(clean)
		}
		if (trail) nodes.push(trail)
		last = idx + raw.length
	}
	if (last < text.length) nodes.push(text.slice(last))
	return nodes.length ? nodes : [text]
}

async function guard<T>(p: Promise<T>): Promise<T | undefined> {
	try {
		return await p
	} catch (e) {
		toast(String((e as Error).message ?? e), 'warn')
	}
}

function toast(text: string, level: 'info' | 'warn' = 'info') {
	const t = h('div', { class: `toast ${level}` }, text)
	$('toasts').append(t)
	setTimeout(() => t.remove(), level === 'warn' ? 9000 : 4500)
}

function modal(content: (close: () => void) => Node[], extraClass = '') {
	const root = $('modal-root')
	const close = () => {
		root.innerHTML = ''
	}
	root.innerHTML = ''
	const bg = h(
		'div',
		{ class: 'modal-bg', onclick: (e: Event) => e.target === bg && close() },
		h('div', { class: `modal${extraClass ? ` ${extraClass}` : ''}` }, content(close))
	)
	root.append(bg)
	return close
}

// ---------- gentle Web Audio chime for allowed incoming calls ----------

function playCallChime() {
	try {
		const ctx = new AudioContext()
		const notes = [523.25, 659.25, 783.99]
		notes.forEach((freq, i) => {
			const osc = ctx.createOscillator()
			const gain = ctx.createGain()
			osc.type = 'sine'
			osc.frequency.value = freq
			gain.gain.setValueAtTime(0.08, ctx.currentTime + i * 0.14)
			gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + i * 0.14 + 0.25)
			osc.connect(gain)
			gain.connect(ctx.destination)
			osc.start(ctx.currentTime + i * 0.14)
			osc.stop(ctx.currentTime + i * 0.14 + 0.26)
		})
	} catch {}
}

let callBannerTimer: number | undefined
function showIncomingCallBanner(evt: IncomingCallEvent) {
	playCallChime()
	const el = $('call-banner')
	el.hidden = false
	el.replaceChildren(
		h('span', { style: 'font-size: 22px' }, evt.isVideo ? '📹' : '📞'),
		h(
			'div',
			{},
			h('div', { class: 'call-banner-title' }, `Incoming ${evt.isVideo ? 'Video' : 'Voice'} Call · ${evt.name}`),
			h('div', { class: 'call-banner-sub' }, `${evt.acc} — Answer on your phone or official WhatsApp Desktop`)
		),
		h('button', { class: 'call-banner-btn', onclick: () => { el.hidden = true } }, 'Dismiss')
	)
	clearTimeout(callBannerTimer)
	callBannerTimer = window.setTimeout(() => {
		el.hidden = true
	}, 25_000)
}

// ---------- rendering: rail ----------

async function loadAccounts() {
	accounts = await api.accounts()
	if (!cur()) current = accounts[0]?.id ?? null
	renderRail()
}

function renderRail() {
	$('rail').replaceChildren(
		...accounts.map(a =>
			h(
				'button',
				{
					class: `acct${a.id === current ? ' current' : ''}`,
					title: `${a.id}${a.me ? ` (+${a.me})` : ''} — ${a.state}`,
					onclick: () => selectAccount(a.id)
				},
				a.picture ? h('img', { src: a.picture, alt: '' }) : initials(a.id),
				h('span', { class: `dot ${a.state}` }),
				a.unread ? h('span', { class: 'badge' }, a.unread > 99 ? '99+' : a.unread) : null
			)
		),
		h('button', { class: 'acct add', title: 'Add WhatsApp account via QR', onclick: addAccountDialog }, '+')
	)
}

function clearSelection() {
	saveDraft()
	openChat = null
	sidebarVersion++
	chatRenderVersion++
	contacts = []
	groups = []
	chats = []
	$('sidebar-list').replaceChildren()
	$('chat-active').hidden = true
	$('panel').replaceChildren()
	$('modal-root').replaceChildren()
	reportFocus()
}

async function selectAccount(id: string) {
	if (current !== id) {
		clearSelection()
		current = id
		localStorage.setItem('account', id)
	}
	await renderAll()
}

const stateText: Record<AccountView['state'], string> = {
	open: 'Connected',
	connecting: 'Connecting…',
	qr: 'Scan QR to link',
	closed: 'Disconnected',
	'logged-out': 'Unlinked'
}

// ---------- rendering: sidebar (search input is persistent, never loses focus) ----------

async function loadSidebarData(chatsOnly = false) {
	const version = ++sidebarVersion
	const a = cur()
	if (!a) {
		chats = []
		contacts = []
		groups = []
		return
	}
	if (chatsOnly) {
		const result = await api.chats(a.id)
		if (current === a.id && version === sidebarVersion) chats = result
		return
	}
	const [c, ct, g, p] = await Promise.all([api.chats(a.id), api.contacts(a.id), api.groups(a.id), api.policy(a.id)])
	if (current !== a.id || version !== sidebarVersion) return
	chats = c
	contacts = ct
	groups = g
	callModeCache = p.callMode
}

function renderSidebarHeader() {
	const head = $('sidebar-head')
	const searchWrap = $('sidebar-search-wrap')
	const a = cur()
	if (!a) {
		searchWrap.hidden = true
		head.replaceChildren()
		$('sidebar-list').replaceChildren(
			h(
				'div',
				{ class: 'empty' },
				h('h3', {}, 'No WhatsApp accounts linked'),
				h('p', {}, 'Add an account with a QR code to sync your contacts and groups.'),
				h('button', { class: 'btn', onclick: addAccountDialog }, 'Link WhatsApp Account')
			)
		)
		return
	}

	searchWrap.hidden = false
	const needsLink = a.state === 'closed' || a.state === 'logged-out'

	head.replaceChildren(
		h(
			'div',
			{ class: 'side-top' },
			h(
				'div',
				{ class: 'side-header-row' },
				h(
					'div',
					{ class: 'side-brand' },
					h('h2', {}, 'WhatsApp ', h('span', { style: 'color:var(--accent)' }, 'X')),
					h('small', {}, `${a.id} · ${stateText[a.state]}`)
				),
				h(
					'div',
					{ class: 'side-actions' },
					needsLink ? h('button', { class: 'btn', onclick: () => relink(a.id) }, 'Link QR') : null,
					h(
						'button',
						{ class: `icon-btn${a.heldCount ? ' hot' : ''}`, title: `Held messages (${a.heldCount})`, onclick: () => showPanel('held') },
						'⏸',
						a.heldCount ? h('span', { class: 'mini-dot' }) : null
					),
					h(
						'button',
						{ class: `icon-btn${a.blockedCallsSinceStudy ? ' hot' : ''}`, title: `Call log (${a.blockedCallsSinceStudy} blocked)`, onclick: () => showPanel('calls') },
						'📞',
						a.blockedCallsSinceStudy ? h('span', { class: 'mini-dot' }) : null
					),
					a.hiddenCount
						? h('button', { class: 'icon-btn', title: `Hidden promotions (${a.hiddenCount})`, 'aria-label': `Hidden promotions (${a.hiddenCount})`, onclick: () => showPanel('hidden') }, '🏷️')
						: null,
					h('button', { class: 'icon-btn', title: 'Read receipts log', onclick: () => showPanel('receipts') }, '✓✓'),
					h('button', { class: 'icon-btn', title: 'Rules & Settings', onclick: () => showPanel('settings') }, '⚙️')
				)
			),
			h(
				'div',
				{ class: `study-bar${a.studyMode ? ' on' : ''}` },
				h(
					'div',
					{},
					h('b', {}, `Study Mode ${a.studyMode ? 'ON' : 'Off'}`),
					h('span', {}, a.studyMode ? 'Call rules & held chats active' : 'All calls alert, nothing held')
				),
				h('button', { class: `switch${a.studyMode ? ' on' : ''}`, title: 'Toggle Study Mode', onclick: () => toggleStudy(a) })
			)
		)
	)

	const unreadCount = chats.filter(c => c.unread > 0).length
	const syncBtn =
		tab === 'contacts'
			? h('button', { class: 'pill sync-pill', disabled: syncing || a.state !== 'open', onclick: () => doSyncContacts(a.id) }, syncing ? 'Syncing…' : '⟳ Sync')
			: tab === 'groups'
				? h('button', { class: 'pill sync-pill', disabled: syncing || a.state !== 'open', onclick: () => doSyncGroups(a.id) }, syncing ? 'Syncing…' : '⟳ Sync')
				: null
	$('sidebar-filters').replaceChildren(
		...[
			h('button', { class: `pill${tab === 'all' ? ' on' : ''}`, onclick: () => setTab('all') }, 'All'),
			h('button', { class: `pill${tab === 'unread' ? ' on' : ''}`, onclick: () => setTab('unread') }, unreadCount ? `Unread ${unreadCount}` : 'Unread'),
			h('button', { class: `pill${tab === 'contacts' ? ' on' : ''}`, onclick: () => setTab('contacts') }, `Contacts ${contacts.length}`),
			h('button', { class: `pill${tab === 'groups' ? ' on' : ''}`, onclick: () => setTab('groups') }, `Groups ${groups.length}`),
			syncBtn
		].filter((n): n is HTMLButtonElement => n !== null)
	)
}

function renderSidebarList() {
	const a = cur()
	if (!a) return
	const list = $('sidebar-list')
	const q = filter.trim().toLowerCase().replace(/^\+/, '')
	const match = (s: string) => !q || s.toLowerCase().includes(q)

	if (tab === 'contacts') {
		const shown = contacts.filter(c => match(`${c.name} ${c.notify ?? ''} ${c.phone ?? ''}`))
		list.replaceChildren(
			...(shown.length
				? shown.map(c =>
						h(
							'div',
							{ class: `chat-item${c.jid === openChat ? ' active' : ''}`, onclick: () => selectChat(c.jid) },
							h('div', { class: 'avatar', style: `background:${avatarColor(c.jid)}` }, initials(c.name)),
							h(
								'div',
								{ class: 'chat-main' },
								h('div', { class: 'row' }, h('span', { class: 'name' }, c.name), c.hasChatHistory ? h('span', { class: 'tag green' }, 'chatted') : null),
								h('div', { class: 'preview' }, [c.phone ? `+${c.phone}` : '', c.notify ? ` · ~${c.notify}` : ''].join(''))
							)
						)
					)
				: [h('div', { class: 'empty' }, q ? 'No matching contact. Enter a full phone number with country code and press Enter.' : 'No contacts synced yet. Click ⟳ Sync.')])
		)
		return
	}

	if (tab === 'groups') {
		const shown = groups.filter(g => match(g.name))
		list.replaceChildren(
			...(shown.length
				? shown.map(g =>
						h(
							'div',
							{ class: `chat-item${g.jid === openChat ? ' active' : ''}`, onclick: () => selectChat(g.jid) },
							h('div', { class: 'avatar', style: `background:${avatarColor(g.jid)}` }, '👥'),
							h(
								'div',
								{ class: 'chat-main' },
								h('div', { class: 'row' }, h('span', { class: 'name' }, g.name), h('span', { class: `time${g.unread ? ' unread' : ''}` }, fmtTime(g.lastTs))),
								h(
									'div',
									{ class: 'row' },
									h('span', { class: 'preview' }, g.participantCount ? `${g.participantCount} participants` : 'Group chat'),
									g.unread ? h('span', { class: 'badge' }, g.unread) : null
								)
							)
						)
					)
				: [h('div', { class: 'empty' }, q ? 'No matching groups.' : 'No groups synced yet. Click ⟳ Sync to fetch your WhatsApp groups.')])
		)
		return
	}

	const base = tab === 'unread' ? chats.filter(c => c.unread > 0) : chats
	const shown = base.filter(c => match(`${c.name} ${c.phone ?? ''}`))
	list.replaceChildren(
		...(shown.length
			? shown.map(c =>
					h(
						'div',
						{ class: `chat-item${c.jid === openChat ? ' active' : ''}`, onclick: () => selectChat(c.jid) },
						h('div', { class: 'avatar', style: `background:${avatarColor(c.jid)}` }, c.isGroup ? '👥' : initials(c.name)),
						h(
							'div',
							{ class: 'chat-main' },
							h('div', { class: 'row' }, h('span', { class: 'name' }, c.name), h('span', { class: `time${c.unread ? ' unread' : ''}` }, fmtTime(c.lastTs))),
							h('div', { class: 'row' }, h('span', { class: 'preview' }, c.lastText || (c.phone ? `+${c.phone}` : '')), c.unread ? h('span', { class: 'badge' }, c.unread) : null),
							c.receipts || c.callsBlocked || c.callsAllowed || c.hold
								? h(
										'div',
										{ class: 'tags' },
										c.receipts ? h('span', { class: 'tag green' }, 'blue ticks on') : null,
										!c.isGroup && callModeCache === 'blocklist' && c.callsBlocked ? h('span', { class: 'tag red' }, 'calls blocked') : null,
										!c.isGroup && callModeCache === 'allowlist' && c.callsAllowed ? h('span', { class: 'tag green' }, 'calls allowed') : null,
										c.hold ? h('span', { class: 'tag amber' }, c.held ? `held ${c.held}` : 'hold') : null
									)
								: null
						)
					)
				)
			: [
					h(
						'div',
						{ class: 'empty' },
						q
							? 'No chat matches. Type a full number with country code (e.g. 9198…) and press Enter to message it.'
							: tab === 'unread'
								? 'All caught up — no unread chats.'
								: 'No chats yet. Link an account or switch to Contacts / Groups.'
					)
				])
	)
}

function setTab(next: typeof tab) {
	tab = next
	renderSidebarHeader()
	renderSidebarList()
	// Per-chat refreshes on All/Unread only reload chats, so bring Contacts/Groups up to date on entry.
	if (next === 'contacts' || next === 'groups') {
		void loadSidebarData()
			.then(() => {
				renderSidebarHeader()
				renderSidebarList()
			})
			.catch(() => {})
	}
}

async function doSyncContacts(acc: string) {
	syncing = true
	renderSidebarHeader()
	const r = await guard(api.syncContacts(acc))
	syncing = false
	await loadSidebarData()
	renderSidebarHeader()
	renderSidebarList()
	if (r) toast(`Contacts synced: ${r.after} total (${r.after - r.before >= 0 ? '+' : ''}${r.after - r.before}).`)
}

async function doSyncGroups(acc: string) {
	syncing = true
	renderSidebarHeader()
	const r = await guard(api.syncGroups(acc))
	syncing = false
	await loadSidebarData()
	renderSidebarHeader()
	renderSidebarList()
	if (r) toast(`Groups synced: ${r.after} participating group(s).`)
}

// ---------- rendering: chat (compose input is persistent!) ----------

function saveDraft() {
	const key = draftKey()
	if (!key) return
	const text = $<HTMLTextAreaElement>('compose-input').value
	if (text || pendingFile || sendMode !== 'normal') drafts.set(key, { text, mode: sendMode, file: pendingFile })
	else drafts.delete(key)
}

async function selectChat(jid: string) {
	if (!current) return
	const input = $<HTMLTextAreaElement>('compose-input')
	saveDraft()
	openChat = jid
	pageSize = 400
	$('chat-active').hidden = true
	input.disabled = true
	clearReply()
	clearAttachment()
	const draft = drafts.get(draftKey())
	input.value = draft?.text ?? ''
	if (draft?.file) setAttachment(draft.file)
	setSendMode(draft?.mode ?? 'normal')
	autoGrowTextarea(input)
	reportFocus()
	await loadSidebarData()
	renderSidebarHeader()
	renderSidebarList()
	await renderChat(true)
	autoGrowTextarea(input)
}

async function renderChat(forceScrollBottom = false) {
	const version = ++chatRenderVersion
	const emptyEl = $('chat-empty')
	const activeEl = $('chat-active')
	const a = cur()
	const chat = openChat

	if (!a || !chat) {
		lastRenderedChatKey = null
		activeEl.hidden = true
		emptyEl.hidden = false
		emptyEl.replaceChildren(
			h(
				'div',
				{ class: 'welcome-card' },
				h('h1', {}, 'WhatsApp ', h('span', {}, 'X')),
				h('p', {}, a ? 'Select a chat to get started.' : 'Link your phone to see recent chats and contacts.'),
				!a ? h('button', { class: 'btn', onclick: addAccountDialog }, 'Link WhatsApp Account') : null
			)
		)
		return
	}

	emptyEl.hidden = true
	const [c, msgs] = await Promise.all([api.chat(a.id, chat), api.messages(a.id, chat, pageSize + 1)])
	if (version !== chatRenderVersion || current !== a.id || openChat !== chat) return
	activeEl.hidden = false
	const more = msgs.length > pageSize
	if (more) msgs.shift()
	// WhatsApp linked this chat to a phone number, which changed its ID. Follow it, or updates stop matching.
	// While a message is sending, wait: the submit handler still needs the old ID and renders again after.
	if (c.jid !== chat && !sending.has(draftKey())) {
		const draft = drafts.get(draftKey())
		drafts.delete(draftKey())
		openChat = c.jid
		if (draft) drafts.set(draftKey(), draft)
		if (lastRenderedChatKey === `${a.id}|${chat}`) lastRenderedChatKey = `${a.id}|${c.jid}`
		renderSidebarList()
	}
	const name = c?.name ?? chat.split('@')[0]
	const isGroup = c?.isGroup ?? chat.endsWith('@g.us')

	const toggle = (list: PolicyList, on: boolean, onText: string, offText: string, tone: '' | 'amber' | 'red' = '') =>
		h(
			'button',
			{ class: `toggle${on ? ' on' : ''}${tone ? ` ${tone}` : ''}`, onclick: () => setListed(list, !on) },
			on ? onText : offText
		)

	const subText = isGroup
		? c.participantCount
			? `Group · ${c.participantCount} participants`
			: 'Group'
		: c.phone
			? `+${c.phone}`
			: ''

	const callToggle = isGroup ? null
		: !a.studyMode || callModeCache === 'everyone' ? h('span', { class: 'toggle', title: 'All calls can ring in this mode' }, 'Calls on')
		: callModeCache === 'blocklist'
			? toggle('call-block', !!c.callsBlocked, 'Calls blocked', 'Calls on', 'red')
			: c.callRings && !c.callsAllowed ? h('span', { class: 'toggle', title: 'Allowed by the unknown numbers setting' }, 'Calls on')
			: toggle('call-allow', !!c.callsAllowed, 'Calls on', 'Calls muted')

	$('chat-header').replaceChildren(
		h('div', { class: 'avatar', style: `background:${avatarColor(chat)}` }, isGroup ? '👥' : initials(name)),
		h('div', { class: 'who' }, h('div', { class: 'name' }, name), h('small', {}, subText)),
		h(
			'div',
			{ class: 'toggles' },
			toggle('notify', c.notify, 'Alerts on', 'Alerts off'),
			h('button', { class: 'toggle' + (c.minutes ? ' on' : ''), title: 'Disappearing messages', onclick: () => timerDialog(a.id, c) },
				c.minutes ? c.minutes + ' min' : 'Timer off'),
			toggle('receipt', !!c.receipts, 'Share reads on', 'Share reads off'),
			callToggle,
			toggle('hold', !!c.hold, 'Held', 'Hold', 'amber')
		)
	)

	const notice = $('chat-notice')
	if (c.held) {
		notice.hidden = false
		notice.replaceChildren(
			h('span', {}, `${c.held} message(s) held in Study Mode.`),
				h('button', { class: 'btn ghost', onclick: () => release(chat) }, 'Release now')
		)
	} else {
		notice.hidden = true
	}

	// Preserve scroll position and active <video>/<audio> playback via incremental DOM patching.
	if (replyTarget && !msgs.some(m => m.id === replyTarget!.id)) clearReply()
	const lightbox = document.querySelector<HTMLImageElement>('.modal.lightbox img')
	if (lightbox && !msgs.some(m => m.media?.url === lightbox.getAttribute('src'))) $('modal-root').replaceChildren()
	const listEl = $('chat-messages')
	const nearBottom = forceScrollBottom || listEl.scrollHeight - listEl.scrollTop - listEl.clientHeight < 90
	listEl.querySelector('.load-older')?.remove()
	patchMessages(listEl, `${a.id}|${openChat}`, msgs, isGroup)
	if (more) listEl.prepend(h('button', { class: 'btn ghost load-older', onclick: async () => {
		const anchor = listEl.querySelector<HTMLElement>('.msg-wrap')
		pageSize += 400
		await renderChat()
		anchor?.scrollIntoView({ block: 'start' })
	} }, 'Load older messages'))
	if (nearBottom) listEl.scrollTop = listEl.scrollHeight
	reportFocus()
	checkVisible()

	// Update compose metadata without touching textarea value or focus!
	$('compose-as').replaceChildren('Sending as ', h('b', {}, `${a.id}${a.me ? ` (+${a.me})` : ''}`))
	const input = $<HTMLTextAreaElement>('compose-input')
	const sendBtn = $<HTMLButtonElement>('compose-send')
	const attachBtn = $<HTMLButtonElement>('attach-btn')
	input.disabled = a.state !== 'open' || sending.has(draftKey())
	sendBtn.disabled = input.disabled
	attachBtn.disabled = input.disabled
	input.placeholder = pendingFile ? 'Add a caption (optional)…' : a.state === 'open' ? 'Type a message' : `${a.id} is not connected`
}

function renderMedia(m: MessageView): Node | null {
	const med = m.media
	if (!med) return null
	if (med.kind === 'image') {
		return h('img', {
			class: 'media-img',
			src: med.url,
			alt: m.text || 'Image',
			loading: 'lazy',
			onclick: () => openLightbox(med.url, m.text)
		})
	}
	if (med.kind === 'sticker') {
		return h('img', { class: 'media-sticker', src: med.url, alt: 'Sticker', loading: 'lazy' })
	}
	if (med.kind === 'video') {
		return h('video', { class: 'media-video', src: med.url, controls: true, preload: 'metadata' })
	}
	if (med.kind === 'audio') {
		return h(
			'div',
			{ class: 'media-audio-wrap' },
			h('span', {}, med.ptt ? '🎤' : '🎵'),
			h('audio', { class: 'media-audio', src: med.url, controls: true, preload: 'metadata' })
		)
	}
	return h(
		'a',
		{ class: 'media-doc', href: med.url, download: med.originalName || 'file', target: '_blank', rel: 'noopener' },
		h('span', { style: 'font-size:22px' }, '📄'),
		h(
			'div',
			{},
			h('div', { class: 'media-doc-name' }, med.originalName || 'Document'),
			h('div', { class: 'media-doc-meta' }, [fmtSize(med.size), med.mimetype].filter(Boolean).join(' · '))
		)
	)
}

function messageSig(m: MessageView): string {
	return JSON.stringify([
		m.fromMe,
		m.senderName,
		m.text,
		m.ts,
		m.status ?? '',
		!!m.isDeleted, m.edited, m.readLocally, m.canForward,
		!!m.isViewOnce, m.mediaRemoved, m.expiresAt, m.deleteOnRead, m.previewOnly,
		m.media ?? null,
		m.quoted ?? null,
		m.reactions ?? null
	])
}

function buildMessageNode(m: MessageView, isGroup: boolean): HTMLElement {
	const ticks = m.fromMe ? (m.status === 'read' || m.status === 'played' ? '✓✓' : m.status === 'delivered' ? '✓✓' : '✓') : ''
	const isStickerOnly = m.media?.kind === 'sticker' && !m.isDeleted && !m.isViewOnce
	const hideRedundantPlaceholder =
		m.media && ['📷 Photo', '🎥 Video', '🎤 Voice message', '🎵 Audio', '✨ Sticker'].includes(m.text)

	const flags: Node[] = []
	if (m.edited) flags.push(h('span', { class: 'flag-badge' }, 'Edited'))
	if (m.isViewOnce) flags.push(h('span', { class: 'flag-badge view-once' }, 'View once'))
	if (m.isDeleted) flags.push(h('span', { class: 'flag-badge deleted' }, 'Deleted'))
	if (m.mediaRemoved) flags.push(h('span', { class: 'flag-badge' }, 'Media unavailable'))
	if (m.previewOnly) flags.push(h('span', { class: 'flag-badge' }, 'Preview only'))
	if (m.deleteOnRead) flags.push(h('span', { class: 'flag-badge' }, m.readDelay ? 'Delete 5s after read receipt' : 'Delete on read receipt'))
	if (m.expiresAt) flags.push(h('span', { class: 'flag-badge', title: new Date(m.expiresAt).toLocaleString() },
		'Expires ' + new Date(m.expiresAt).toLocaleTimeString()))

	const bubbleClasses = [
		'msg',
		m.fromMe ? 'me' : '',
		isStickerOnly ? 'sticker-only' : '',
		m.isDeleted ? 'deleted' : '',
		m.isViewOnce ? 'view-once' : ''
	]
		.filter(Boolean)
		.join(' ')

	return h(
		'div',
		{ class: `msg-wrap${m.fromMe ? ' me' : ''}`, 'data-msg-id': m.id, 'data-unread': !m.readLocally && !m.fromMe ? '1' : undefined, 'data-sig': messageSig(m) },
		h(
			'div',
			{ class: bubbleClasses },
			h('button', { type: 'button', class: 'msg-reply-btn', title: 'Message actions', 'aria-label': 'Message actions', onclick: () => messageActions(m) }, '•••'),
			isGroup && !m.fromMe ? h('div', { class: 'sender' }, m.senderName) : null,
			m.quoted
				? h(
						'div',
						{ class: 'quoted-box', onclick: () => scrollToMessage(m.quoted!.id) },
						h('div', { class: 'quoted-sender' }, m.quoted.senderName),
						h('div', { class: 'quoted-text' }, m.quoted.text)
					)
				: null,
			flags.length ? h('div', { class: 'msg-flags' }, flags) : null,
			renderMedia(m),
			!hideRedundantPlaceholder && !isStickerOnly ? h('div', { class: 'msg-text' }, ...linkifyText(m.text)) : null,
			h(
				'div',
				{ class: 'meta' },
				new Date(m.ts * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
				ticks ? h('span', { title: m.status ?? 'sent', 'aria-label': m.status, class: `ticks${m.status === 'read' || m.status === 'played' ? ' read' : ''}` }, ticks) : null
			)
		),
		m.reactions?.length
			? h(
					'div',
					{ class: 'reactions' },
					...m.reactions.map(r => h('span', { class: 'reaction-pill' }, r.count > 1 ? `${r.emoji} ${r.count}` : r.emoji))
				)
			: null
	)
}

/** Update the message list without tearing down unchanged nodes or interrupting playing media. */
function patchMessages(listEl: HTMLElement, chatKey: string, msgs: MessageView[], isGroup: boolean) {
	if (!msgs.length) {
		lastRenderedChatKey = chatKey
		listEl.replaceChildren(h('div', { class: 'empty' }, 'No messages loaded in this chat yet. New incoming and outgoing messages will appear here.'))
		return
	}

	if (lastRenderedChatKey !== chatKey || listEl.querySelector('.empty')) {
		lastRenderedChatKey = chatKey
		listEl.replaceChildren(...renderMessages(msgs, isGroup))
		return
	}

	const existingById = new Map<string, HTMLElement>()
	for (const node of listEl.querySelectorAll<HTMLElement>('.msg-wrap[data-msg-id]')) {
		existingById.set(node.dataset.msgId!, node)
	}
	const existingDays = new Map<string, HTMLElement>()
	for (const d of listEl.querySelectorAll<HTMLElement>('.day[data-day]')) {
		existingDays.set(d.dataset.day!, d)
	}

	// Remove everything that is going away *before* walking, including headers of days with no
	// remaining messages. Then kept nodes are already in order and never get moved: moving a node
	// out of the document pauses any <video>/<audio> playing inside it.
	const wantedIds = new Set(msgs.map(m => m.id))
	for (const [id, node] of existingById) {
		if (!wantedIds.has(id)) node.remove()
	}
	const wantedDays = new Set(msgs.map(m => new Date(m.ts * 1000).toDateString()))
	for (const [day, node] of existingDays) {
		if (!wantedDays.has(day)) {
			node.remove()
			existingDays.delete(day)
		}
	}

	let lastDay = ''
	let cursor: ChildNode | null = listEl.firstChild
	const place = (node: HTMLElement) => {
		if (cursor === node) {
			cursor = node.nextSibling
			return
		}
		listEl.insertBefore(node, cursor)
	}

	for (const m of msgs) {
		const day = new Date(m.ts * 1000).toDateString()
		if (day !== lastDay) {
			let dayEl = existingDays.get(day)
			if (!dayEl) {
				dayEl = h('div', { class: 'day', 'data-day': day }, new Date(m.ts * 1000).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' }))
			}
			place(dayEl)
			lastDay = day
		}

		const sig = messageSig(m)
		const prev = existingById.get(m.id)
		if (prev && prev.dataset.sig === sig) {
			place(prev)
			continue
		}

		// If a video/audio player inside this bubble is currently playing, patch ticks/reactions in place.
		const activeMedia = prev?.querySelector<HTMLMediaElement>('video, audio')
		if (prev && activeMedia && !activeMedia.paused && !activeMedia.ended && !m.isDeleted) {
			// Keep the old signature so content changes are rendered when playback stops.
			if (!activeMedia.dataset.refreshOnPause) {
				activeMedia.dataset.refreshOnPause = 'true'
				const refresh = () => {
					activeMedia.removeEventListener('pause', refresh)
					activeMedia.removeEventListener('ended', refresh)
					delete activeMedia.dataset.refreshOnPause
					void renderChat()
				}
				activeMedia.addEventListener('pause', refresh)
				activeMedia.addEventListener('ended', refresh)
			}
			const meta = prev.querySelector('.meta')
			if (meta) {
				const ticks = m.fromMe ? (m.status === 'read' || m.status === 'played' ? '✓✓' : m.status === 'delivered' ? '✓✓' : '✓') : ''
				const tickEl = ticks ? h('span', { title: m.status ?? 'sent', 'aria-label': m.status, class: `ticks${m.status === 'read' || m.status === 'played' ? ' read' : ''}` }, ticks) : null
				meta.replaceChildren(...[new Date(m.ts * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }), tickEl].filter(Boolean) as (Node | string)[])
			}
			const oldReactions = prev.querySelector('.reactions')
			if (oldReactions) oldReactions.remove()
			if (m.reactions?.length) {
				prev.append(h('div', { class: 'reactions' }, ...m.reactions.map(r => h('span', { class: 'reaction-pill' }, r.count > 1 ? `${r.emoji} ${r.count}` : r.emoji))))
			}
			place(prev)
			continue
		}

		const fresh = buildMessageNode(m, isGroup)
		if (prev && prev === cursor) {
			cursor = prev.nextSibling
			prev.replaceWith(fresh)
		} else {
			if (prev) prev.remove()
			place(fresh)
		}
	}
	// Drop any leftover orphan day headers after the last message.
	while (cursor) {
		const next = cursor.nextSibling
		cursor.remove()
		cursor = next
	}
}

function renderMessages(msgs: MessageView[], isGroup: boolean): Node[] {
	const out: Node[] = []
	let lastDay = ''
	for (const m of msgs) {
		const day = new Date(m.ts * 1000).toDateString()
		if (day !== lastDay) {
			out.push(h('div', { class: 'day', 'data-day': day }, new Date(m.ts * 1000).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })))
			lastDay = day
		}
		out.push(buildMessageNode(m, isGroup))
	}
	return out
}

function openLightbox(url: string, caption?: string) {
	modal(
		close => [
			h('img', { src: url, alt: caption || 'Image' }),
			caption && caption !== '📷 Photo' ? h('p', { style: 'margin:0;text-align:center' }, caption) : null,
			h(
				'div',
				{ class: 'actions', style: 'margin-top:4px' },
				h('a', { class: 'btn ghost', href: url, download: '', style: 'text-decoration:none' }, 'Download'),
				h('button', { class: 'btn', onclick: close }, 'Close')
			)
		].filter(Boolean) as Node[],
		'lightbox'
	)
}

// ---------- right drawer ----------

function showPanel(p: typeof panel) {
	panel = panel === p ? null : p
	void renderPanel()
}

async function renderPanel() {
	const requested = panel
	const el = $('panel')
	const a = cur()
	if (!panel || !a) {
		el.hidden = true
		return
	}
	el.hidden = false
	const titles = { calls: 'Call Log', receipts: 'Receipts Received', held: 'Held Messages', hidden: 'Hidden Promotions', settings: 'Rules & Settings' }
	let body: Node[] = []

	if (panel === 'calls') {
		const calls = await api.calls(a.id)
		body = calls.length
			? calls.map(c =>
					h(
						'div',
						{ class: 'line' },
						h('div', {}, h('span', { class: c.allowed ? 'ok' : 'bad' }, c.allowed ? 'Allowed' : 'Blocked'), ` · ${c.isVideo ? 'video' : 'voice'} · ${c.name}`),
						h('div', { class: 'sub' }, `${new Date(c.date).toLocaleString()} — ${c.reason}`)
					)
				)
			: [h('div', { class: 'empty' }, 'No call attempts logged yet.')]
	} else if (panel === 'receipts') {
		const rs = await api.receipts(a.id)
		body = rs.length
			? rs.map(r =>
					h(
						'div',
						{ class: 'line' },
						h('div', {}, h('b', {}, r.status), ` · ${r.name}`),
						h('div', { class: 'sub' }, `${new Date(r.at).toLocaleString()}${r.text ? ` — “${r.text.slice(0, 60)}”` : ''}`)
					)
				)
			: [h('div', { class: 'empty' }, 'No delivery/read receipts logged yet.')]
	} else if (panel === 'held') {
		const held = chats.filter(c => c.held)
		body = [
			h('p', { class: 'sub' }, 'Messages from held chats arrive silently while Study Mode is on.'),
			...held.map(c =>
				h('div', { class: 'setting' }, h('div', {}, c.name, h('div', { class: 'sub' }, `${c.held} held`)), h('button', { class: 'btn ghost', onclick: () => release(c.jid) }, 'Release'))
			),
			held.length ? h('button', { class: 'btn', onclick: () => release() }, 'Release all') : h('div', { class: 'empty' }, 'Nothing held right now.')
		]
	} else if (panel === 'hidden') {
		body = [
			h('p', { class: 'sub' }, 'These look like ads, so they are not shown in your chats. To show them, turn off Hide promotions in Rules & Settings.'),
			...(await api.hidden(a.id)).map(m =>
				h('div', { class: 'line' }, h('div', {}, h('b', {}, m.name), ` · ${m.text}`), h('div', { class: 'sub' }, new Date(m.ts * 1000).toLocaleString()))
			)
		]
	} else {
		const p = await api.policy(a.id)
		if (a.id !== current || requested !== panel) return
		callModeCache = p.callMode
		const people = (title: string, list: { jid: string; name: string }[], kind: PolicyList) => [
			h('div', { class: 'section' }, title),
			...(list.length
				? list.map(x => h('div', { class: 'setting' }, h('span', {}, x.name), h('button', { class: 'x', title: 'Remove', onclick: () => setListed(kind, false, x.jid) }, '×')))
				: [h('div', { class: 'sub' }, 'None yet. Toggle per chat in the chat header.')])
		]
		const modeBtn = (mode: CallMode, label: string) =>
			h(
				'button',
				{
					class: `seg-btn${p.callMode === mode ? ' on' : ''}`,
					onclick: async () => {
						await api.setCallMode(a.id, mode)
						await renderAll()
					}
				},
				label
			)

		body = [
			h('div', { class: 'section' }, 'Calls during Study Mode'),
			h('div', { class: 'segmented' }, modeBtn('blocklist', 'Blocklist'), modeBtn('allowlist', 'Allowlist'), modeBtn('everyone', 'Everyone')),
			h(
				'div',
				{ class: 'sub', style: 'margin-bottom:8px' },
				p.callMode === 'blocklist'
					? 'Alert for all callers except people on your blocklist.'
					: p.callMode === 'allowlist'
						? 'Alert only for people on your allowlist.'
						: 'Alert for every incoming call.'
			),
			p.callMode === 'allowlist'
				? h(
						'div',
						{ class: 'setting' },
						h('div', {}, 'Allow unknown numbers', h('div', { class: 'sub' }, 'Callers not in your contacts')),
						h('button', { class: `switch${p.allowUnknown ? ' on' : ''}`, onclick: async () => { await api.setAllowUnknown(a.id, !p.allowUnknown); void renderPanel() } })
					)
				: null,
			h('div', { class: 'section' }, 'Messages'),
			h('p', { class: 'sub' }, 'Share reads controls what this device sends. One tick means sent, two mean delivered, and blue means a read receipt arrived. Other devices and privacy settings can affect receipts.'),
			h('button', { class: 'btn ghost', onclick: testAlert }, 'Test notification'),
			h('p', { class: 'sub' }, 'Keep the app open or minimized. Turn on Alerts in each chat. Check Windows notifications and Do not disturb if the test is silent.'),
			h(
				'div',
				{ class: 'setting' },
				h('div', {}, 'Hide promotions', h('div', { class: 'sub' }, 'Filter Jio, Lenskart and likely business offers. Use 🏷️ above your chats to see what was hidden.')),
				h('button', { class: `switch${p.hidePromotions ? ' on' : ''}`, 'aria-label': 'Hide promotions', onclick: async () => { await guard(api.setPromotions(a.id, !p.hidePromotions)); await renderAll() } })
			),
			...people('Send blue ticks (read receipts)', p.receiptAllowlist, 'receipt'),
			...(p.callMode === 'blocklist' ? people('Blocked callers', p.callBlocklist, 'call-block') : people('Allowed callers', p.callAllowlist, 'call-allow')),
			...people('Held chats during study', p.holdChats, 'hold'),
			h('div', { class: 'section' }, 'Account'),
			h(
				'div',
				{ class: 'setting' },
				h('div', {}, 'Account picture', h('div', { class: 'sub' }, 'Shown only in this app, to tell your accounts apart.')),
				a.picture ? h('button', { class: 'btn ghost', onclick: () => savePicture(a.id, null) }, 'Clear') : null,
				h('button', { class: 'btn ghost', onclick: () => choosePicture(a.id) }, a.picture ? 'Change' : 'Choose')
			),
			h(
				'div',
				{ class: 'setting' },
				h('div', {}, a.id, h('div', { class: 'sub' }, stateText[a.state])),
				a.state === 'open'
					? h('button', { class: 'btn danger', onclick: () => confirmLogout(a.id) }, 'Unlink')
					: h('button', { class: 'btn danger', onclick: () => forget(a.id) }, 'Remove')
			)
		].filter(Boolean) as Node[]
	}

	if (a.id !== current || requested !== panel) return
	el.replaceChildren(
		h('div', { class: 'panel-head' }, h('h3', {}, titles[panel]), h('button', { class: 'x', onclick: () => showPanel(null) }, '×')),
		h('div', { class: 'panel-body' }, body)
	)
}

// ---------- actions ----------

async function renderAll() {
	await loadAccounts()
	await loadSidebarData()
	renderSidebarHeader()
	renderSidebarList()
	await renderChat()
	await renderPanel()
}

async function testAlert() {
	if (navigator.userAgent.includes('Electron/')) {
		await guard(call('testAlert'))
	} else if ('Notification' in window && await Notification.requestPermission() === 'granted') {
		new Notification('WhatsApp X', { body: 'Your test alert arrived.' })
	} else toast('Allow notifications for this site in your browser.', 'warn')
}

async function setListed(list: PolicyList, on: boolean, jid = openChat) {
	if (!current || !jid) return
	const acc = current
	if (list === 'notify' && on && !navigator.userAgent.includes('Electron/')) {
		if (!('Notification' in window) || await Notification.requestPermission() !== 'granted') {
			toast('Allow notifications for this site in your browser first.', 'warn')
			return
		}
	}
	await guard(api.setListed(acc, list, jid, on))
	await renderAll()
}

async function release(chat?: string) {
	if (!current) return
	const n = await guard(api.release(current, chat))
	if (n != null) toast(`Released ${n} message(s) to your inbox.`)
	await renderAll()
}

async function toggleStudy(a: AccountView) {
	const summary = await guard(api.setStudy(a.id, !a.studyMode))
	await renderAll()
	if (summary) {
		modal(close => [
			h('h3', {}, 'Study session finished'),
			h('div', { class: 'stat' }, h('span', {}, 'Duration'), h('b', {}, `${summary.minutes} min`)),
			h('div', { class: 'stat' }, h('span', {}, 'Blocked calls silenced'), h('b', {}, summary.blockedCalls)),
			h('div', { class: 'stat' }, h('span', {}, 'Held messages released'), h('b', {}, summary.released)),
			h('p', {}, 'Released messages are now in your inbox, still marked unread locally.'),
			h('div', { class: 'actions' }, h('button', { class: 'btn', onclick: close }, 'Done'))
		])
	}
}

function addAccountDialog() {
	modal(close => {
		const input = h('input', { placeholder: 'e.g. personal, study, spare' })
		const go = async () => {
			const id = input.value.trim()
			if (!id) return
			const ok = await guard(api.addAccount(id).then(() => true))
			if (!ok) return
			close()
			clearSelection()
			qrFor = id
			current = id
			localStorage.setItem('account', id)
			openChat = null
			await renderAll()
			const existingQr = await api.currentQr(id).catch(() => null)
			showQr(id, existingQr)
		}
		input.addEventListener('keydown', e => e.key === 'Enter' && void go())
		setTimeout(() => input.focus())
		return [
			h('h3', {}, 'Add WhatsApp Account'),
			h('p', {}, 'Give this account a short name. A QR code will appear — scan it in WhatsApp › Linked devices › Link a device.'),
			input,
			h('p', { style: 'font-size:12px' }, '⚠ Unofficial client: test with a spare number first to avoid account restrictions.'),
			h('div', { class: 'actions' }, h('button', { class: 'btn ghost', onclick: close }, 'Cancel'), h('button', { class: 'btn', onclick: go }, 'Generate QR'))
		]
	})
}

async function relink(id: string) {
	qrFor = id
	await guard(api.relink(id))
	const existingQr = await api.currentQr(id).catch(() => null)
	showQr(id, existingQr)
}

function showQr(acc: string, dataUrl: string | null) {
	if (qrFor !== acc) return
	modal(close => [
		h('h3', {}, `Link "${acc}"`),
		h('p', {}, '1. Open WhatsApp on your phone\n2. Tap Menu / Settings › Linked devices\n3. Tap Link a device and scan this QR code'),
		dataUrl
			? h('div', { class: 'qr-frame' }, h('img', { src: dataUrl, alt: 'WhatsApp QR code' }))
			: h('div', { class: 'empty' }, 'Generating QR code…'),
		h(
			'div',
			{ class: 'actions' },
			h('button', { class: 'btn ghost', onclick: () => void relink(acc) }, 'Refresh QR'),
			h('button', { class: 'btn', onclick: () => { qrFor = null; close() } }, 'Close')
		)
	])
}

async function savePicture(acc: string, picture: string | null) {
	await guard(api.setPicture(acc, picture))
	await renderAll()
}

function choosePicture(acc: string) {
	const input = h('input', { type: 'file', accept: 'image/*' })
	input.onchange = async () => {
		const file = input.files?.[0]
		if (!file) return
		const img = await createImageBitmap(file).catch(() => null)
		if (!img) return toast('That file could not be opened as a picture. Try a JPG or PNG.', 'warn')
		// Crop the middle square and shrink it to icon size.
		const side = Math.min(img.width, img.height)
		const canvas = h('canvas', { width: 96, height: 96 })
		canvas.getContext('2d')!.drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, 0, 0, 96, 96)
		await savePicture(acc, canvas.toDataURL('image/webp', 0.9))
	}
	input.click()
}

function confirmLogout(id: string) {
	modal(close => [
		h('h3', {}, `Unlink "${id}"?`),
		h('p', {}, 'Removes this client from WhatsApp Linked Devices. Local messages stay until you remove the account.'),
		h(
			'div',
			{ class: 'actions' },
			h('button', { class: 'btn ghost', onclick: close }, 'Cancel'),
			h('button', { class: 'btn danger', onclick: async () => { close(); await guard(api.logout(id)); await renderAll() } }, 'Unlink')
		)
	])
}

function forget(id: string) {
	modal(close => [
		h('h3', {}, `Remove "${id}"?`),
		h('p', {}, 'Permanently deletes local messages, cached media, logs, and rules for this account. If this PC is still listed under Linked devices on your phone, remove it there too.'),
		h(
			'div',
			{ class: 'actions' },
			h('button', { class: 'btn ghost', onclick: close }, 'Cancel'),
			h(
				'button',
				{
					class: 'btn danger',
					onclick: async () => {
						close()
						if (!await guard(api.forget(id).then(() => true))) return
						clearSelection()
						for (const key of drafts.keys()) if (key.startsWith(id + '|')) drafts.delete(key)
						if (current === id) current = null
						panel = null
						await renderAll()
					}
				},
				'Remove'
			)
		)
	])
}

// ---------- wire persistent search & compose inputs once ----------

function timerDialog(acc: string, c: ChatView) {
	modal(close => {
		const input = h('input', { type: 'number', min: 0, step: 'any', required: true,
			value: c.minutes || '', placeholder: 'Minutes, e.g. 0.5 or 30', 'aria-label': 'Minutes' })
		const save = async (minutes: number) => {
			if (await guard(api.setTimer(acc, c.jid, minutes).then(() => true))) {
				close()
				await renderChat()
			}
		}
		return [h('form', { onsubmit: (e: Event) => { e.preventDefault(); void save(input.valueAsNumber) } },
			h('h3', {}, 'Disappearing messages'),
			h('p', {}, 'New messages disappear here after this many minutes. Enter 0.5 for 30 seconds. Time starts when sent, including unread and held messages. Earlier timers keep running.'),
			input,
			h('p', {}, 'For messages sent here, the app also asks WhatsApp to delete them when the time is up, or once it reconnects. Others may keep copies.'),
			h('div', { class: 'actions' },
				h('button', { type: 'button', class: 'btn ghost', onclick: close }, 'Cancel'),
				c.minutes ? h('button', { type: 'button', class: 'btn ghost', onclick: () => save(0) }, 'Turn off') : null,
				h('button', { class: 'btn' }, 'Save')))]
	})
}

function messageActions(m: MessageView) {
	const acc = current!, chat = openChat!
	modal(close => [
		h('h3', {}, 'Message'),
		h('div', { class: 'action-list' },
			h('button', { onclick: () => { close(); setReply(m) } }, 'Reply'),
			m.canForward ? h('button', { onclick: () => forwardDialog(acc, chat, m) }, 'Forward') : null,
			m.canEdit ? h('button', { onclick: () => editDialog(acc, chat, m) }, Date.now() - m.ts * 1000 >= 900000 ? 'Send correction' : 'Edit') : null,
			m.fromMe && chat.endsWith('@g.us') ? h('button', { onclick: () => groupInfo(acc, chat, m.id) }, 'Message info') : null,
			h('button', { onclick: async () => {
				close()
				await guard(api.hide(acc, chat, m.id))
			} }, 'Hide on this device'),
			m.fromMe && !m.isDeleted ? h('button', { class: 'danger', onclick: async () => {
				close()
				if (await guard(api.deleteMessage(acc, chat, m.id).then(() => true))) toast('Deletion requested. WhatsApp may decline older messages.')
			} }, 'Delete') : null,
			h('button', { onclick: close }, 'Cancel'))
	])
}

function editDialog(acc: string, chat: string, m: MessageView) {
	const old = Date.now() - m.ts * 1000 >= 900000
	modal(close => {
		const input = h('textarea', { rows: 5, value: m.text, 'aria-label': 'Message text' })
		const submit = h('button', { class: 'btn', onclick: async () => {
			if (!input.value.trim() || input.value === m.text || current !== acc || openChat !== chat) return
			submit.disabled = true
			const request = old ? api.send(acc, chat, input.value, m.id) : api.edit(acc, chat, m.id, input.value)
			if (await guard(request.then(() => true))) close()
			submit.disabled = false
		} }, old ? 'Send correction' : 'Save edit')
		return [h('h3', {}, old ? 'Send a correction' : 'Edit message'),
			h('p', {}, old ? 'The edit window closed. This sends a new reply and keeps the original.' : 'WhatsApp marks edits for everyone.'),
			input, h('div', { class: 'actions' }, h('button', { class: 'btn ghost', onclick: close }, 'Cancel'), submit)]
	})
}

async function groupInfo(acc: string, chat: string, id: string) {
	const data = await guard(api.groupReads(acc, chat, id))
	if (!data || current !== acc || openChat !== chat) return
	modal(close => [
		h('h3', {}, 'Message info'),
		h('p', {}, 'Current members. A missing receipt does not prove the message is unread.'),
		...([['Read', data.read], ['No read receipt', data.waiting]] as const).map(([label, list]) => {
			return h('div', {}, h('h4', {}, `${label} · ${list.length}`), ...list.map(name => h('div', { class: 'line' }, name)))
		}),
		h('div', { class: 'actions' }, h('button', { class: 'btn', onclick: close }, 'Close'))
	])
}

function forwardDialog(acc: string, chat: string, m: MessageView) {
	modal(close => {
		const search = h('input', { type: 'search', placeholder: 'Name or full phone number', 'aria-label': 'Forward to' })
		const list = h('div', { class: 'action-list recipients' })
		const people = new Map([...chats, ...contacts, ...groups].map(c => [c.jid, c.name]))
		let sending = false
		const send = async (jid: string) => {
			if (sending) return
			sending = true
			if (await guard(api.forward(acc, chat, m.id, jid).then(() => true))) {
				close()
				toast('Forwarded')
			}
			sending = false
		}
		const render = () => {
			const q = search.value.toLowerCase().trim()
			const rows = [...people].filter(([jid, name]) => (name + ' ' + jid.split('@')[0]).toLowerCase().includes(q))
			const digits = q.replace(/[ +()-]/g, '')
			if (/^\d{7,15}$/.test(digits) && !people.has(digits + '@s.whatsapp.net')) rows.unshift([digits + '@s.whatsapp.net', '+' + digits])
			list.replaceChildren(...rows.map(([jid, name]) => h('button', { onclick: () => send(jid) }, name,
				h('small', {}, jid.endsWith('@g.us') ? 'Group' : jid.split('@')[0]))))
		}
		search.oninput = render
		render()
		return [h('h3', {}, 'Forward to'), h('p', {}, 'Select one recipient to send a regular copy.'), search, list,
			h('div', { class: 'actions' }, h('button', { class: 'btn ghost', onclick: close }, 'Cancel'))]
	})
}

let sendMode: 'normal' | 'once' | 'read' = 'normal'
function setSendMode(mode: typeof sendMode) {
	sendMode = mode
	const btn = $('send-mode')
	btn.textContent = mode === 'normal' ? '①' : mode === 'once' ? 'View once' : 'On read'
	btn.classList.toggle('on', mode !== 'normal')
}

function chooseMode() {
	modal(close => {
		const option = (mode: typeof sendMode, label: string) => h('button', { onclick: () => { setSendMode(mode); close() } }, label)
		const native = !pendingFile ? !openChat?.endsWith('@g.us') : /^(image\/(jpeg|png|webp)|video\/.+|audio\/ogg)$/i.test(pendingFile.type)
		return [h('h3', {}, 'Send this message'),
			h('div', { class: 'action-list' },
				option('normal', 'Normal'),
				native ? option('once', pendingFile ? 'View once' : 'View once text · 5s after read') : null,
				pendingFile && !openChat?.endsWith('@g.us') ? option('read', 'Delete after read receipt') : null,
				h('button', { onclick: close }, 'Cancel')),
			h('p', {}, 'Photos, videos and Ogg voice notes use View Once. In direct chats, text is sent normally and deletion is requested 5 seconds after a read receipt. Without a receipt it can remain.'),
			h('p', {}, 'Other files in direct chats can be sent normally and deleted on a read receipt. This can fail and does not prevent saving.')]
	})
}

function setReply(m: MessageView) {
	replyTarget = { id: m.id, senderName: m.fromMe ? 'You' : m.senderName, text: m.text }
	renderComposeStrips()
	$<HTMLTextAreaElement>('compose-input').focus()
}

function clearReply() {
	replyTarget = null
	renderComposeStrips()
}

function setAttachment(file: File) {
	if (sending.has(draftKey())) return
	if (file.size > 25 * 1024 * 1024) {
		toast('File exceeds the 25 MB limit.', 'warn')
		return
	}
	if (pendingFilePreviewUrl) URL.revokeObjectURL(pendingFilePreviewUrl)
	pendingFile = file
	pendingFilePreviewUrl = file.type.startsWith('image/') && file.type !== 'image/svg+xml' ? URL.createObjectURL(file) : null
	renderComposeStrips()
	$<HTMLTextAreaElement>('compose-input').focus()
}

function clearAttachment() {
	if (pendingFilePreviewUrl) URL.revokeObjectURL(pendingFilePreviewUrl)
	pendingFile = null
	pendingFilePreviewUrl = null
	const fileInput = $<HTMLInputElement>('compose-file')
	if (fileInput) fileInput.value = ''
	renderComposeStrips()
}

function renderComposeStrips() {
	const replyEl = $('compose-reply')
	if (replyTarget) {
		replyEl.hidden = false
		replyEl.replaceChildren(
			h(
				'div',
				{ class: 'compose-strip-body' },
				h('div', { class: 'compose-strip-title' }, `Replying to ${replyTarget.senderName}`),
				h('div', { class: 'compose-strip-sub' }, replyTarget.text)
			),
			h('button', { type: 'button', class: 'x', title: 'Cancel reply', onclick: clearReply }, '×')
		)
	} else {
		replyEl.hidden = true
	}

	const attachEl = $('compose-attach')
	if (pendingFile) {
		attachEl.hidden = false
		const thumb = pendingFilePreviewUrl
			? h('img', { class: 'attach-thumb', src: pendingFilePreviewUrl, alt: pendingFile.name })
			: h('span', { style: 'font-size:24px' }, pendingFile.type.startsWith('video/') ? '🎥' : pendingFile.type.startsWith('audio/') ? '🎵' : '📄')
		attachEl.replaceChildren(
			thumb,
			h(
				'div',
				{ class: 'compose-strip-body' },
				h('div', { class: 'compose-strip-title' }, pendingFile.name || 'Attachment'),
				h('div', { class: 'compose-strip-sub' }, [fmtSize(pendingFile.size), pendingFile.type || 'file'].filter(Boolean).join(' · '))
			),
			h('button', { type: 'button', class: 'x', title: 'Remove attachment', onclick: clearAttachment }, '×')
		)
	} else {
		attachEl.hidden = true
	}
	const input = $<HTMLTextAreaElement>('compose-input')
	if (input && !input.disabled) input.placeholder = pendingFile ? 'Add a caption (optional)…' : 'Type a message'
}

function scrollToMessage(id: string) {
	const el = document.querySelector<HTMLElement>(`.msg-wrap[data-msg-id="${CSS.escape(id)}"]`)
	if (!el) return
	el.scrollIntoView({ behavior: 'smooth', block: 'center' })
	const bubble = el.querySelector('.msg')
	if (bubble) {
		bubble.classList.remove('flash')
		void (bubble as HTMLElement).offsetWidth
		bubble.classList.add('flash')
	}
}

function autoGrowTextarea(el: HTMLTextAreaElement) {
	el.style.height = 'auto'
	el.style.height = `${Math.min(el.scrollHeight, 120)}px`
}

function initStaticControls() {
	const searchInput = $<HTMLInputElement>('sidebar-search-input')
	const clearBtn = $<HTMLButtonElement>('sidebar-search-clear')
	const searchForm = $<HTMLFormElement>('sidebar-search-form')

	searchInput.addEventListener('input', () => {
		filter = searchInput.value
		clearBtn.hidden = !filter
		renderSidebarList()
	})
	clearBtn.addEventListener('click', () => {
		filter = ''
		searchInput.value = ''
		clearBtn.hidden = true
		renderSidebarList()
		searchInput.focus()
	})
	searchForm.addEventListener('submit', async e => {
		e.preventDefault()
		const a = cur()
		if (!a) return
		if (/^\+?[\d\s-]{7,}$/.test(filter.trim())) {
			const jid = await guard(api.resolveChat(a.id, filter.trim()))
			if (jid) {
				filter = ''
				searchInput.value = ''
				clearBtn.hidden = true
				await selectChat(jid)
			}
		}
	})

	const emojiBar = $('compose-emoji-bar')
	const composeInput = $<HTMLTextAreaElement>('compose-input')
	const composeForm = $<HTMLFormElement>('compose-form')

	emojiBar.replaceChildren(
		...QUICK_EMOJIS.map(em =>
			h(
				'button',
				{
					type: 'button',
					class: 'emoji-btn',
					onclick: () => {
						const start = composeInput.selectionStart ?? composeInput.value.length
						const end = composeInput.selectionEnd ?? composeInput.value.length
						composeInput.value = composeInput.value.slice(0, start) + em + composeInput.value.slice(end)
						composeInput.focus()
						composeInput.setSelectionRange(start + em.length, start + em.length)
						autoGrowTextarea(composeInput)
					}
				},
				em
			)
		)
	)

	$('send-mode').addEventListener('click', chooseMode)
	$('emoji-toggle').addEventListener('click', () => {
		emojiBar.hidden = !emojiBar.hidden
	})

	composeInput.addEventListener('input', () => {
		saveDraft()
		autoGrowTextarea(composeInput)
	})
	composeInput.addEventListener('keydown', e => {
		if (e.key === 'Enter' && !e.shiftKey) {
			e.preventDefault()
			composeForm.requestSubmit()
		}
	})

	const fileInput = $<HTMLInputElement>('compose-file')
	$('attach-btn').addEventListener('click', () => fileInput.click())
	fileInput.addEventListener('change', () => {
		const f = fileInput.files?.[0]
		if (f) setAttachment(f)
	})

	// Clipboard paste (images/files) right into the compose box
	composeInput.addEventListener('paste', e => {
		const file = e.clipboardData?.files?.[0]
		// Apps like Excel and Word put an image of the copied content next to the text: paste the text then.
		const hasText = !!e.clipboardData?.types.includes('text/plain')
		if (file && !hasText) {
			e.preventDefault()
			setAttachment(file)
		}
	})

	// Drag-and-drop files onto the active chat pane
	const chatActive = $('chat-active')
	chatActive.addEventListener('dragover', e => {
		if (!openChat) return
		e.preventDefault()
		chatActive.classList.add('drag-over')
	})
	chatActive.addEventListener('dragleave', e => {
		// Leaving through a child fires dragleave on that child: check where the pointer went instead.
		if (!chatActive.contains(e.relatedTarget as Node | null)) chatActive.classList.remove('drag-over')
	})
	chatActive.addEventListener('drop', e => {
		e.preventDefault()
		chatActive.classList.remove('drag-over')
		const file = e.dataTransfer?.files?.[0]
		if (file && openChat) setAttachment(file)
	})

	composeForm.addEventListener('submit', async e => {
		e.preventDefault()
		const a = cur()
		if (!a || !openChat) return
		if (composeInput.disabled || sending.has(draftKey())) return
		const text = composeInput.value
		const mode = sendMode
		if (mode === 'read' && !pendingFile) return toast('Attach a file or change the send mode.', 'warn')
		if (mode !== 'normal' && pendingFile?.type.startsWith('audio/') && text.trim()) return toast('Remove the voice note caption first.', 'warn')
		const replyId = replyTarget?.id
		if (!pendingFile && !text.trim()) return
		// The user may switch chats while this sends (uploads can take a while): remember which chat it was.
		const sentKey = draftKey()
		sending.add(sentKey)
		const sentAcc = a.id
		const sentChat = openChat

		const sendBtn = $<HTMLButtonElement>('compose-send')
		composeInput.disabled = true
		sendBtn.disabled = true
		$<HTMLButtonElement>('attach-btn').disabled = true
		let ok: boolean | undefined
		let captionFailed = false
		if (pendingFile) {
			const result = await guard(api.sendMedia(a.id, openChat, pendingFile, text.trim() || undefined, replyId, mode))
			ok = !!result
			captionFailed = result?.captionSent === false
		} else {
			ok = await guard(api.send(a.id, openChat, text, replyId, mode === 'once').then(() => true))
		}
		sending.delete(sentKey)
		if (draftKey() === sentKey) {
			composeInput.disabled = cur()?.state !== 'open'
			sendBtn.disabled = composeInput.disabled
			$<HTMLButtonElement>('attach-btn').disabled = composeInput.disabled
		}
		if (ok) {
			if (captionFailed) {
				drafts.set(sentKey, { text, mode: 'normal', file: null })
				toast('Audio sent, but its caption failed. Send the text separately.', 'warn')
			} else {
				drafts.delete(sentKey)
			}
			// Only clear the compose box if it still belongs to the chat we sent to; switching chats
			// already reset the reply and attachment, and the box now holds the other chat's draft.
			if (current === sentAcc && openChat === sentChat) {
				if (!captionFailed) {
					composeInput.value = ''
					autoGrowTextarea(composeInput)
					clearReply()
				}
				setSendMode('normal')
				clearAttachment()
			}
		}
		void renderChat()
		composeInput.focus()
	})
}

// ---------- real-time SSE events ----------

let refreshTimer: number | undefined
let pendingChatRefresh = false
let pendingFullSidebarRefresh = false

function connectEvents() {
	const es = new EventSource('/api/events')
	// The server drops focus when the last event stream closes; re-report it after every (re)connect.
	let connected = false
	es.addEventListener('open', () => {
		reportFocus(true)
		if (connected) void renderAll()
		connected = true
	})
	es.addEventListener('refresh', ev => {
		const { acc, chat } = JSON.parse((ev as MessageEvent).data) as { acc: string; chat?: string }
		if (!chat) pendingFullSidebarRefresh = true
		if (acc === current && (!chat || chat === openChat)) pendingChatRefresh = true
		if (refreshTimer !== undefined) return
		refreshTimer = window.setTimeout(async () => {
			refreshTimer = undefined
			const full = pendingFullSidebarRefresh
			const refreshOpen = pendingChatRefresh
			pendingFullSidebarRefresh = false
			pendingChatRefresh = false
			await loadAccounts()
			// The chats-only shortcut is enough for the All/Unread tabs; the Groups and Contacts tabs
			// show unread counts and ordering from their own lists, so reload those too.
			await loadSidebarData(!full && (tab === 'all' || tab === 'unread'))
			renderSidebarHeader()
			renderSidebarList()
			if (refreshOpen) await renderChat(false)
			if (panel && panel !== 'settings') await renderPanel()
		}, 150)
	})
	es.addEventListener('qr', ev => {
		const { acc, dataUrl } = JSON.parse((ev as MessageEvent).data) as { acc: string; dataUrl: string | null }
		if (dataUrl) showQr(acc, dataUrl)
		else if (qrFor === acc) {
			qrFor = null
			$('modal-root').innerHTML = ''
		}
	})
	es.addEventListener('toast', ev => {
		const { acc, text, level } = JSON.parse((ev as MessageEvent).data) as { acc: string; text: string; level: 'info' | 'warn' }
		toast(`${acc}: ${text}`, level)
	})
	es.addEventListener('alert-error', ev => toast(JSON.parse((ev as MessageEvent).data), 'warn'))
	es.addEventListener('notification', ev => {
		if (!('Notification' in window) || Notification.permission !== 'granted') return
		const { acc, chat, title, body } = JSON.parse((ev as MessageEvent).data)
		const n = new Notification(title, { body, tag: acc + '|' + chat })
		n.onclick = async () => {
			window.focus()
			if (current !== acc) await selectAccount(acc)
			await selectChat(chat)
		}
	})
	es.addEventListener('open-chat', async ev => {
		const { acc, chat } = JSON.parse((ev as MessageEvent).data) as { acc: string; chat: string }
		if (current !== acc) await selectAccount(acc)
		await selectChat(chat)
	})
	es.addEventListener('incoming-call', ev => {
		const data = JSON.parse((ev as MessageEvent).data) as IncomingCallEvent
		showIncomingCallBanner(data)
	})
}

const viewId = crypto.randomUUID()
const messageList = $('chat-messages')
const focused = () => document.visibilityState === 'visible' && document.hasFocus() && !$('chat-active').hidden
let lastFocus = ''
function reportFocus(force = false) {
	const looking = focused() && !$('modal-root').childElementCount && current && openChat && messageList.scrollHeight - messageList.scrollTop - messageList.clientHeight < 90
	const key = looking ? draftKey() : ''
	if (!force && key === lastFocus) return
	lastFocus = key
	void api.setFocus(viewId, looking ? current! : undefined, looking ? openChat! : undefined).catch(() => { lastFocus = '' })
}

let frame = 0
function checkVisible() {
	if (frame) return
	frame = requestAnimationFrame(() => {
		frame = 0
		reportFocus()
		if (!current || !openChat || !focused() || lastRenderedChatKey !== draftKey() || $('modal-root').childElementCount) return
		const box = messageList.getBoundingClientRect()
		const visible = [...messageList.querySelectorAll<HTMLElement>('[data-unread]')].filter(el => {
			const rect = el.getBoundingClientRect()
			return rect.bottom > box.top && rect.top < box.bottom
		})
		if (!visible.length) return
		for (const el of visible) delete el.dataset.unread
		void api.visible(current, openChat, visible.map(el => el.dataset.msgId!)).catch(e => {
			for (const el of visible) el.dataset.unread = '1'
			toast(e.message, 'warn')
		})
	})
}

initStaticControls()
connectEvents()
messageList.addEventListener('scroll', checkVisible, { passive: true })
window.addEventListener('resize', checkVisible)
window.addEventListener('focus', checkVisible)
window.addEventListener('blur', () => reportFocus())
window.addEventListener('pagehide', () => void api.setFocus(viewId).catch(() => {}))
document.addEventListener('visibilitychange', checkVisible)
new MutationObserver(checkVisible).observe($('modal-root'), { childList: true })
reportFocus(true)
void renderAll()
