/** Shapes shared by the Electron main process and the renderer (type-only). */

export interface AccountView {
	id: string
	state: 'connecting' | 'qr' | 'open' | 'closed' | 'logged-out'
	me?: string
	studyMode: boolean
	heldCount: number
	blockedCallsSinceStudy: number
	unread: number
}

export interface ChatView {
	jid: string
	name: string
	phone?: string
	isGroup: boolean
	lastText: string
	lastTs: number
	unread: number
	held: number
	receipts: boolean
	callsAllowed: boolean
	hold: boolean
}

export interface ContactView {
	jid: string
	name: string
	phone?: string
	/** Name the person set for themselves, when different from the saved name. */
	notify?: string
	saved: boolean
}

export interface MessageView {
	id: string
	fromMe: boolean
	sender: string
	senderName: string
	text: string
	ts: number
	readLocally: boolean
	status?: 'sent' | 'delivered' | 'read' | 'played'
}

export interface CallView {
	date: string
	from: string
	name: string
	isVideo: boolean
	allowed: boolean
	reason: string
}

export interface ReceiptView {
	at: string
	chat: string
	name: string
	status: string
	messageId: string
	text?: string
}

export interface PolicyView {
	studyMode: boolean
	callMode: 'everyone' | 'allowlist'
	allowUnknown: boolean
	receiptAllowlist: { jid: string; name: string }[]
	callAllowlist: { jid: string; name: string }[]
	holdChats: { jid: string; name: string }[]
}

export interface StudySummary {
	released: number
	blockedCalls: number
	minutes: number
}

export type PolicyList = 'receipt' | 'call' | 'hold'

/** Methods exposed to the renderer as window.api. */
export interface Api {
	accounts(): Promise<AccountView[]>
	addAccount(id: string): Promise<void>
	relink(id: string): Promise<void>
	logout(id: string): Promise<void>
	forget(id: string): Promise<void>

	chats(acc: string): Promise<ChatView[]>
	chat(acc: string, jid: string): Promise<ChatView>
	contacts(acc: string): Promise<ContactView[]>
	syncContacts(acc: string): Promise<{ before: number; after: number }>
	messages(acc: string, chat: string): Promise<MessageView[]>
	openChat(acc: string, chat: string | null): Promise<{ receiptSent: boolean } | null>
	send(acc: string, chat: string, text: string): Promise<void>
	resolveChat(acc: string, input: string): Promise<string>

	policy(acc: string): Promise<PolicyView>
	setListed(acc: string, list: PolicyList, chat: string, on: boolean): Promise<void>
	setCallMode(acc: string, mode: 'everyone' | 'allowlist'): Promise<void>
	setAllowUnknown(acc: string, on: boolean): Promise<void>
	setStudy(acc: string, on: boolean): Promise<StudySummary | null>

	calls(acc: string): Promise<CallView[]>
	receipts(acc: string): Promise<ReceiptView[]>
	release(acc: string, chat?: string): Promise<number>

	on(event: 'refresh', cb: (e: { acc: string; chat?: string }) => void): void
	on(event: 'qr', cb: (e: { acc: string; dataUrl: string | null }) => void): void
	on(event: 'toast', cb: (e: { acc: string; text: string; level: 'info' | 'warn' }) => void): void
	on(event: 'open-chat', cb: (e: { acc: string; chat: string }) => void): void
}
