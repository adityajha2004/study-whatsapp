/** Shapes shared between the backend server and the web/Electron frontend (type-only). */

export type AccountState = 'connecting' | 'qr' | 'open' | 'closed' | 'logged-out'
export type CallMode = 'everyone' | 'blocklist' | 'allowlist'
export type PolicyList = 'receipt' | 'call-allow' | 'call-block' | 'hold' | 'notify'

export interface AccountView {
	id: string
	/** Data URL of the picture chosen for this account. */
	picture?: string
	state: AccountState
	me?: string
	studyMode: boolean
	heldCount: number
	blockedCallsSinceStudy: number
	unread: number
	/** Messages kept out of the chats by the promotions filter. */
	hiddenCount: number
	contactCount: number
	groupCount: number
}

export interface ChatView {
	jid: string
	name: string
	phone?: string
	isGroup: boolean
	participantCount?: number
	lastText: string
	lastTs: number
	unread: number
	held: number
	receipts: boolean
	callsAllowed: boolean
	callRings: boolean
	callsBlocked: boolean
	hold: boolean
	notify: boolean
	minutes: number
}

export interface ContactView {
	jid: string
	name: string
	phone?: string
	/** Name the person set for themselves, when different from the saved name. */
	notify?: string
	saved: boolean
	hasChatHistory: boolean
}

export interface GroupView {
	jid: string
	name: string
	participantCount: number
	lastTs: number
	unread: number
}

export interface HiddenView {
	name: string
	text: string
	ts: number
}

export interface MediaView {
	kind: 'image' | 'video' | 'audio' | 'sticker' | 'document'
	url: string
	mimetype: string
	originalName?: string
	size?: number
	ptt?: boolean
}

export interface QuotedView {
	id: string
	senderName: string
	text: string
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
	media?: MediaView
	edited?: boolean
	canForward: boolean
	canEdit: boolean
	readDelay?: number
	isViewOnce?: boolean
	deleteOnRead?: boolean
	expiresAt?: number
	previewOnly?: boolean
	isDeleted?: boolean
	/** The media file was deleted to stay under the disk quota. */
	mediaRemoved?: boolean
	deletedAt?: number
	reactions?: { emoji: string; count: number }[]
	quoted?: QuotedView
}

export interface CallView {
	callId: string
	date: string
	from: string
	name: string
	isVideo: boolean
	isGroup: boolean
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
	callMode: CallMode
	allowUnknown: boolean
	hidePromotions: boolean
	receiptAllowlist: { jid: string; name: string }[]
	callAllowlist: { jid: string; name: string }[]
	callBlocklist: { jid: string; name: string }[]
	holdChats: { jid: string; name: string }[]
}

export interface StudySummary {
	released: number
	blockedCalls: number
	minutes: number
}

export interface IncomingCallEvent {
	acc: string
	callId: string
	from: string
	name: string
	isVideo: boolean
	isGroup: boolean
	reason: string
}
