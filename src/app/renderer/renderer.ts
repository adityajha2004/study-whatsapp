import type { AccountView, Api, ChatView, ContactView, MessageView, PolicyList } from '../api.js'

declare global {
	interface Window {
		api: Api
	}
}
const api = window.api

// ---------- tiny DOM helper (text only: message content never becomes HTML) ----------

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
const $ = (id: string) => document.getElementById(id)!

// ---------- state ----------

let accounts: AccountView[] = []
let current: string | null = localStorage.getItem('account')
let openChat: string | null = null
let chats: ChatView[] = []
let contacts: ContactView[] = []
let view: 'chats' | 'contacts' = 'chats'
let filter = ''
let syncing = false
let panel: null | 'calls' | 'receipts' | 'held' | 'settings' = null
let qrFor: string | null = null

const cur = () => accounts.find(a => a.id === current)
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

async function guard<T>(p: Promise<T>): Promise<T | undefined> {
	try {
		return await p
	} catch (e) {
		toast(String((e as Error).message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), 'warn')
	}
}

function toast(text: string, level: 'info' | 'warn' = 'info') {
	const t = h('div', { class: `toast ${level}` }, text)
	$('toasts').append(t)
	setTimeout(() => t.remove(), level === 'warn' ? 9000 : 5000)
}

function modal(content: (close: () => void) => Node[]) {
	const root = $('modal-root')
	const close = () => (root.innerHTML = '')
	root.innerHTML = ''
	const bg = h('div', { class: 'modal-bg', onclick: (e: Event) => e.target === bg && close() }, h('div', { class: 'modal' }, content(close)))
	root.append(bg)
	return close
}

// ---------- rendering ----------

async function loadAccounts() {
	accounts = await api.accounts()
	if (!cur()) current = accounts[0]?.id ?? null
	renderRail()
}

function renderRail() {
	const rail = $('rail')
	rail.replaceChildren(
		...accounts.map(a =>
			h(
				'button',
				{
					class: `acct${a.id === current ? ' current' : ''}`,
					title: `${a.id}${a.me ? ` (+${a.me})` : ''} — ${a.state}`,
					onclick: () => selectAccount(a.id)
				},
				initials(a.id),
				h('span', { class: `dot ${a.state}` }),
				a.unread ? h('span', { class: 'badge' }, a.unread > 99 ? '99+' : a.unread) : null
			)
		),
		h('button', { class: 'acct add', title: 'Link another account', onclick: addAccountDialog }, '+')
	)
}

async function selectAccount(id: string) {
	if (current !== id) {
		current = id
		localStorage.setItem('account', id)
		openChat = null
		await api.openChat(id, null)
	}
	await renderAll()
}

async function renderAll() {
	await loadAccounts()
	await renderSidebar()
	await renderChat()
	await renderPanel()
}

const stateText: Record<AccountView['state'], string> = {
	open: 'Connected',
	connecting: 'Connecting…',
	qr: 'Waiting for QR scan',
	closed: 'Not connected',
	'logged-out': 'Unlinked'
}

async function renderSidebar() {
	const side = $('sidebar')
	const a = cur()
	if (!a) {
		side.replaceChildren(
			h('div', { class: 'empty' }, 'No accounts yet.', h('br'), h('br'), h('button', { class: 'btn', onclick: addAccountDialog }, 'Link a WhatsApp account'))
		)
		return
	}
	chats = await api.chats(a.id)
	contacts = await api.contacts(a.id)
	const match = (text: string) => !filter || text.toLowerCase().includes(filter.toLowerCase().replace(/^\+/, ''))
	const shown = view === 'chats' ? chats.filter(c => match(`${c.name} ${c.phone ?? ''}`)) : []
	const shownContacts = view === 'contacts' ? contacts.filter(c => match(`${c.name} ${c.notify ?? ''} ${c.phone ?? ''}`)) : []

	const needsLink = a.state === 'closed' || a.state === 'logged-out'
	side.replaceChildren(
		h(
			'div',
			{ class: 'side-head' },
			h(
				'div',
				{ class: 'side-title' },
				h('h2', {}, a.id, h('small', {}, `${a.me ? `+${a.me} · ` : ''}${stateText[a.state]}`)),
				needsLink ? h('button', { class: 'btn', onclick: () => relink(a.id) }, 'Link') : null
			),
			h(
				'div',
				{ class: `study${a.studyMode ? ' on' : ''}` },
				h('div', {}, h('b', {}, `Study mode ${a.studyMode ? 'ON' : 'off'}`), h('span', {}, a.studyMode ? 'Call and hold rules active' : 'All calls ring, nothing held')),
				h('button', { class: `switch${a.studyMode ? ' on' : ''}`, title: 'Toggle study mode', onclick: () => toggleStudy(a) })
			),
			h(
				'div',
				{ class: 'counters' },
				h('button', { class: `chip${a.heldCount ? ' hot' : ''}`, onclick: () => showPanel('held') }, `Held ${a.heldCount}`),
				h('button', { class: `chip${a.blockedCallsSinceStudy ? ' hot' : ''}`, onclick: () => showPanel('calls') }, `Blocked calls ${a.blockedCallsSinceStudy}`),
				h('button', { class: 'chip', onclick: () => showPanel('receipts') }, 'Receipts'),
				h('button', { class: 'chip', onclick: () => showPanel('settings') }, 'Rules')
			),
			h(
				'div',
				{ class: 'tabs' },
				h('button', { class: `tab${view === 'chats' ? ' on' : ''}`, onclick: () => setView('chats') }, 'Chats'),
				h('button', { class: `tab${view === 'contacts' ? ' on' : ''}`, onclick: () => setView('contacts') }, `Contacts ${contacts.length}`),
				view === 'contacts'
					? h('button', { class: 'chip', disabled: syncing || a.state !== 'open', title: 'Fetch saved names from your phone again', onclick: () => syncContacts(a.id) }, syncing ? 'Syncing…' : '⟳ Sync')
					: null
			),
			h(
				'form',
				{
					class: 'search',
					onsubmit: async (e: Event) => {
						e.preventDefault()
						// A phone number that isn't in the list starts a new chat.
						if (/^\+?[\d\s-]{7,}$/.test(filter) && !shown.length && !shownContacts.length) {
							const jid = await guard(api.resolveChat(a.id, filter))
							if (jid) {
								filter = ''
								await selectChat(jid)
							}
						}
					}
				},
				h('input', {
					placeholder: 'Search or new number (e.g. 9198…)',
					value: filter,
					oninput: (e: Event) => {
						filter = (e.target as HTMLInputElement).value
						void renderSidebar().then(() => {
							const i = side.querySelector('input')!
							i.focus()
							i.setSelectionRange(i.value.length, i.value.length)
						})
					}
				})
			)
		),
		view === 'contacts'
			? h(
					'div',
					{ class: 'chat-list' },
					shownContacts.length
						? shownContacts.map(c =>
								h(
									'div',
									{ class: `chat-item${c.jid === openChat ? ' active' : ''}`, onclick: () => selectChat(c.jid) },
									h('div', { class: 'avatar' }, initials(c.name)),
									h(
										'div',
										{ class: 'chat-main' },
										h('div', { class: 'row' }, h('span', { class: 'name' }, c.name)),
										h('div', { class: 'preview' }, [c.phone ? `+${c.phone}` : '', c.notify ? ` · ~${c.notify}` : ''].join(''))
									)
								)
							)
						: h(
								'div',
								{ class: 'empty' },
								filter
									? 'No contact matches. Type a full number with country code and press Enter to message it.'
									: 'No contacts yet. Press ⟳ Sync to fetch the names saved on your phone.'
							)
				)
			: h(
			'div',
			{ class: 'chat-list' },
			shown.length
				? shown.map(c =>
						h(
							'div',
							{ class: `chat-item${c.jid === openChat ? ' active' : ''}`, onclick: () => selectChat(c.jid) },
							h('div', { class: 'avatar' }, c.isGroup ? '👥' : initials(c.name)),
							h(
								'div',
								{ class: 'chat-main' },
								h('div', { class: 'row' }, h('span', { class: 'name' }, c.name), h('span', { class: 'time' }, fmtTime(c.lastTs))),
								h('div', { class: 'row' }, h('span', { class: 'preview' }, c.lastText), c.unread ? h('span', { class: 'badge' }, c.unread) : null),
								h(
									'div',
									{ class: 'tags' },
									c.receipts ? h('span', { class: 'tag green' }, 'receipts on') : null,
									c.callsAllowed ? h('span', { class: 'tag green' }, 'calls allowed') : null,
									c.hold ? h('span', { class: 'tag amber' }, c.held ? `held ${c.held}` : 'hold') : null
								)
							)
						)
					)
				: h('div', { class: 'empty' }, filter ? 'No match. Type a full number with country code and press Enter to start a chat.' : 'No messages yet. New messages appear here as they arrive.')
		)
	)
}

function setView(v: typeof view) {
	view = v
	filter = ''
	void renderSidebar()
}

async function syncContacts(acc: string) {
	syncing = true
	void renderSidebar()
	const r = await guard(api.syncContacts(acc))
	syncing = false
	await renderSidebar()
	if (r) toast(`Contacts synced: ${r.after} (${r.after - r.before >= 0 ? '+' : ''}${r.after - r.before}).`)
}

async function selectChat(jid: string) {
	if (!current) return
	openChat = jid
	const r = await guard(api.openChat(current, jid))
	await renderSidebar()
	await renderChat()
	if (r?.receiptSent) toast('Read receipt sent (this contact is allowed to see them).')
}

async function renderChat() {
	const pane = $('chat')
	const a = cur()
	if (!a || !openChat) {
		pane.replaceChildren(
			h(
				'div',
				{ class: 'placeholder' },
				h(
					'div',
					{},
					h('h1', {}, 'Study WhatsApp'),
					'Opening a chat here marks it read only on this computer.',
					h('br'),
					'Blue ticks are sent only to contacts you allow.',
					h('br'),
					h('br'),
					h('small', {}, 'Your phone still sends its own receipts if you open chats on it.')
				)
			)
		)
		return
	}
	const c = await api.chat(a.id, openChat)
	const msgs = await api.messages(a.id, openChat)
	const name = c?.name ?? openChat.split('@')[0]
	const isGroup = c?.isGroup ?? openChat.endsWith('@g.us')

	const toggle = (list: PolicyList, on: boolean, onText: string, offText: string, amber = false) =>
		h(
			'button',
			{ class: `toggle${on ? ' on' : ''}${amber ? ' amber' : ''}`, onclick: () => setListed(list, !on) },
			on ? onText : offText
		)

	const list = h('div', { class: 'messages' }, ...renderMessages(msgs, isGroup))
	pane.replaceChildren(
		h(
			'div',
			{ class: 'chat-head' },
			h('div', { class: 'avatar' }, isGroup ? '👥' : initials(name)),
			h('div', { class: 'who' }, h('div', { class: 'name' }, name), h('small', {}, c?.phone ? `+${c.phone}` : isGroup ? 'Group' : '')),
			h(
				'div',
				{ class: 'toggles' },
				toggle('receipt', !!c?.receipts, '✓✓ Read receipts: sent', '✓✓ Read receipts: hidden'),
				isGroup ? null : toggle('call', !!c?.callsAllowed, '📞 Calls: allowed', '📞 Calls: blocked in study'),
				toggle('hold', !!c?.hold, '⏸ Held during study', '⏸ Hold during study', true)
			)
		),
		...(c?.held ? [h('div', { class: 'notice' }, `${c.held} message(s) held. `, h('button', { class: 'chip', onclick: () => release(openChat!) }, 'Release now'))] : []),
		list,
		h(
			'div',
			{ class: 'compose' },
			h('div', { class: 'as' }, 'Sending as ', h('b', {}, `${a.id}${a.me ? ` (+${a.me})` : ''}`)),
			h(
				'form',
				{
					onsubmit: async (e: Event) => {
						e.preventDefault()
						const input = (e.target as HTMLFormElement).querySelector('input')!
						const text = input.value
						if (!text.trim()) return
						input.disabled = true
						const ok = await guard(api.send(a.id, openChat!, text).then(() => true))
						input.disabled = false
						if (ok) input.value = ''
						input.focus()
					}
				},
				h('input', { placeholder: a.state === 'open' ? 'Type a message' : `${a.id} is not connected`, disabled: a.state !== 'open' }),
				h('button', { class: 'btn', disabled: a.state !== 'open' }, 'Send')
			)
		)
	)
	list.scrollTop = list.scrollHeight
}

function renderMessages(msgs: MessageView[], isGroup: boolean): Node[] {
	const out: Node[] = []
	let lastDay = ''
	for (const m of msgs) {
		const day = new Date(m.ts * 1000).toDateString()
		if (day !== lastDay) {
			out.push(h('div', { class: 'day' }, new Date(m.ts * 1000).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })))
			lastDay = day
		}
		const ticks = m.fromMe ? (m.status === 'read' || m.status === 'played' ? '✓✓' : m.status === 'delivered' ? '✓✓' : '✓') : ''
		out.push(
			h(
				'div',
				{ class: `msg${m.fromMe ? ' me' : ''}` },
				isGroup && !m.fromMe ? h('div', { class: 'sender' }, m.senderName) : null,
				m.text,
				h(
					'div',
					{ class: 'meta' },
					new Date(m.ts * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
					ticks ? h('span', { class: `ticks${m.status === 'read' || m.status === 'played' ? ' read' : ''}` }, ` ${ticks}`) : null
				)
			)
		)
	}
	return out
}

// ---------- right panel ----------

function showPanel(p: typeof panel) {
	panel = panel === p ? null : p
	void renderPanel()
}

async function renderPanel() {
	const el = $('panel')
	const a = cur()
	if (!panel || !a) {
		el.hidden = true
		return
	}
	el.hidden = false
	const titles = { calls: 'Call attempts', receipts: 'Receipts you received', held: 'Held messages', settings: 'Rules' }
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
			: [h('div', { class: 'empty' }, 'No call attempts yet.')]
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
			: [h('div', { class: 'empty' }, 'No receipts yet. Send someone a message and they will appear here when it is delivered or read.')]
	} else if (panel === 'held') {
		const held = chats.filter(c => c.held)
		body = [
			h('p', { class: 'sub' }, 'Messages from held chats arrive silently while study mode is on. They are still delivered to your phone.'),
			...held.map(c =>
				h('div', { class: 'setting' }, h('div', {}, c.name, h('div', { class: 'sub' }, `${c.held} held`)), h('button', { class: 'btn ghost', onclick: () => release(c.jid) }, 'Release'))
			),
			held.length ? h('button', { class: 'btn', onclick: () => release() }, 'Release all') : h('div', { class: 'empty' }, 'Nothing held.')
		]
	} else {
		const p = await api.policy(a.id)
		const people = (title: string, list: { jid: string; name: string }[], kind: PolicyList) => [
			h('div', { class: 'section' }, title),
			...(list.length
				? list.map(x => h('div', { class: 'setting' }, h('span', {}, x.name), h('button', { class: 'x', title: 'Remove', onclick: () => setListed(kind, false, x.jid) }, '×')))
				: [h('div', { class: 'sub' }, 'Nobody yet. Use the buttons at the top of a chat.')])
		]
		body = [
			h('div', { class: 'section' }, 'Calls during study mode'),
			h(
				'div',
				{ class: 'setting' },
				h('div', {}, 'Only allowed callers', h('div', { class: 'sub' }, 'Others are logged silently, not rejected')),
				h('button', { class: `switch${p.callMode === 'allowlist' ? ' on' : ''}`, onclick: async () => { await api.setCallMode(a.id, p.callMode === 'allowlist' ? 'everyone' : 'allowlist'); void renderPanel() } })
			),
			h(
				'div',
				{ class: 'setting' },
				h('div', {}, 'Allow unknown numbers', h('div', { class: 'sub' }, 'Callers not in your contacts')),
				h('button', { class: `switch${p.allowUnknown ? ' on' : ''}`, onclick: async () => { await api.setAllowUnknown(a.id, !p.allowUnknown); void renderPanel() } })
			),
			...people('Get read receipts (blue ticks)', p.receiptAllowlist, 'receipt'),
			...people('Allowed callers', p.callAllowlist, 'call'),
			...people('Held during study', p.holdChats, 'hold'),
			h('div', { class: 'section' }, 'Account'),
			h(
				'div',
				{ class: 'setting' },
				h('div', {}, a.id, h('div', { class: 'sub' }, stateText[a.state])),
				a.state === 'open'
					? h('button', { class: 'btn danger', onclick: () => confirmLogout(a.id) }, 'Unlink')
					: h('button', { class: 'btn danger', onclick: () => forget(a.id) }, 'Remove')
			)
		]
	}
	el.replaceChildren(
		h('div', { class: 'panel-head' }, h('h3', {}, titles[panel]), h('button', { class: 'x', onclick: () => showPanel(null) }, '×')),
		h('div', { class: 'panel-body' }, body)
	)
}

// ---------- actions ----------

async function setListed(list: PolicyList, on: boolean, jid = openChat) {
	if (!current || !jid) return
	await guard(api.setListed(current, list, jid, on))
	await renderAll()
}

async function release(chat?: string) {
	if (!current) return
	const n = await guard(api.release(current, chat))
	if (n != null) toast(`Released ${n} message(s) to the inbox.`)
	await renderAll()
}

async function toggleStudy(a: AccountView) {
	const summary = await guard(api.setStudy(a.id, !a.studyMode))
	await renderAll()
	if (summary)
		modal(close => [
			h('h3', {}, 'Study session finished'),
			h('div', { class: 'stat' }, h('span', {}, 'Duration'), h('b', {}, `${summary.minutes} min`)),
			h('div', { class: 'stat' }, h('span', {}, 'Calls kept quiet'), h('b', {}, summary.blockedCalls)),
			h('div', { class: 'stat' }, h('span', {}, 'Held messages released'), h('b', {}, summary.released)),
			h('p', {}, 'Released messages are in your inbox, still unread here.'),
			h('div', { class: 'actions' }, h('button', { class: 'btn', onclick: close }, 'OK'))
		])
}

function addAccountDialog() {
	modal(close => {
		const input = h('input', { placeholder: 'e.g. personal, work, spare' })
		const go = async () => {
			const id = input.value.trim()
			if (!id) return
			const ok = await guard(api.addAccount(id).then(() => true))
			if (!ok) return
			close()
			qrFor = id
			current = id
			localStorage.setItem('account', id)
			openChat = null
			await renderAll()
			showQr(id, null)
		}
		input.addEventListener('keydown', e => e.key === 'Enter' && go())
		setTimeout(() => input.focus())
		return [
			h('h3', {}, 'Link a WhatsApp account'),
			h('p', {}, 'Give it a short name. A QR code will appear: scan it on the phone in WhatsApp › Linked devices › Link a device.'),
			input,
			h('p', {}, '⚠ This is an unofficial client. Test with a spare number before using your main one.'),
			h('div', { class: 'actions' }, h('button', { class: 'btn ghost', onclick: close }, 'Cancel'), h('button', { class: 'btn', onclick: go }, 'Continue'))
		]
	})
}

async function relink(id: string) {
	qrFor = id
	await guard(api.relink(id))
	showQr(id, null)
}

function showQr(acc: string, dataUrl: string | null) {
	if (qrFor !== acc) return
	modal(close => [
		h('h3', {}, `Link "${acc}"`),
		h('p', {}, 'On the phone: WhatsApp › Settings › Linked devices › Link a device, then scan this code.'),
		dataUrl ? h('img', { src: dataUrl, width: 280, height: 280, alt: 'QR code' }) : h('div', { class: 'empty' }, 'Getting a QR code…'),
		h('div', { class: 'actions' }, h('button', { class: 'btn ghost', onclick: () => { qrFor = null; close() } }, 'Close'))
	])
}

function confirmLogout(id: string) {
	modal(close => [
		h('h3', {}, `Unlink "${id}"?`),
		h('p', {}, 'This removes this computer from the account’s linked devices. Messages saved here stay until you remove the account.'),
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
		h('p', {}, 'Deletes its saved messages, logs and rules from this computer. This cannot be undone.'),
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
						await guard(api.forget(id))
						if (current === id) current = null
						openChat = null
						panel = null
						await renderAll()
					}
				},
				'Remove'
			)
		)
	])
}

// ---------- events from the main process ----------

let refreshTimer: number | undefined
let refreshChat = false
api.on('refresh', ({ acc, chat }) => {
	if (acc === current && (!chat || chat === openChat)) refreshChat = true
	clearTimeout(refreshTimer)
	// History sync can fire hundreds of updates; batch them.
	refreshTimer = window.setTimeout(async () => {
		await loadAccounts()
		await renderSidebar()
		if (refreshChat) await renderChat()
		refreshChat = false
		if (panel && panel !== 'settings') await renderPanel()
	}, 150)
})
api.on('qr', ({ acc, dataUrl }) => {
	if (dataUrl) showQr(acc, dataUrl)
	else if (qrFor === acc) {
		qrFor = null
		$('modal-root').innerHTML = ''
	}
})
api.on('toast', ({ acc, text, level }) => toast(`${acc}: ${text}`, level))
api.on('open-chat', async ({ acc, chat }) => {
	if (current !== acc) await selectAccount(acc)
	await selectChat(chat)
})

void renderAll()
