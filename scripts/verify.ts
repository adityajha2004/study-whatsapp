import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

// Isolate test data in a temp directory before importing policy/account modules.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'study-wa-verify-'))
process.env.STUDY_WA_DATA = tmpDir
process.env.STUDY_WA_MEDIA_MAX_MB = 'invalid quota'
process.env.STUDY_WA_LOG_MAX_MB = 'invalid quota'

const { defaultPolicy } = await import('../src/policy.js')
const { Account } = await import('../src/account.js')
const { EventLog } = await import('../src/store.js')
const { AccountManager } = await import('../src/server/manager.js')
const { startServer } = await import('../src/server/http.js')

let passed = 0
async function test(name: string, fn: () => Promise<void> | void) {
	await fn()
	passed++
	console.log(`  ✓ ${name}`)
}

console.log('Running WhatsApp X verification suite...\n')

// 1. Crash-resilient EventLog
await test('Crash-resilient EventLog skips corrupted JSONL lines', () => {
	const logDir = path.join(tmpDir, 'log-test')
	const log = new EventLog(logDir)
	log.append('messages', { id: 'ok1', text: 'hello' })
	fs.appendFileSync(path.join(logDir, 'messages.jsonl'), '{"broken": true\n')
	log.append('messages', { id: 'ok2', text: 'world' })
	const rows = log.read('messages')
	assert.equal(rows.length, 2)
	assert.equal(rows[0].id, 'ok1')
	assert.equal(rows[1].id, 'ok2')
})

// 2. Pillar 1 + Pillar 4: Asymmetric read-receipt gate + stealth presence gate + privacy caching
await test('Pillar 1 & 4: Receipt gate blocks non-allowlisted reads, allows allowlisted, caches privacy, blocks online presence', async () => {
	const pol = defaultPolicy()
	pol.receiptAllowlist = ['911111111111@s.whatsapp.net']
	const acc = new Account('p1', () => pol)

	const sentReceipts: any[] = []
	const sentPresence: string[] = []
	let privacyCalls = 0

	const fakeSock: any = {
		user: { id: '910000000000:1@s.whatsapp.net' },
		signalRepository: { lidMapping: { getPNForLID: async () => null, getLIDForPN: async () => null } },
		sendReceipts: async (keys: any[], type: string) => sentReceipts.push({ keys, type }),
		sendReceipt: async (jid: string, _p: any, ids: string[], type: string) => sentReceipts.push({ jid, ids, type }),
		readMessages: async () => {},
		fetchPrivacySettings: async () => {
			privacyCalls++
			return { readreceipts: 'all' }
		},
		sendPresenceUpdate: async (type: string) => sentPresence.push(type)
	}

	acc.sock = fakeSock
	acc.state = 'open'
	;(acc as any).installReceiptGate(fakeSock)

	// Stealth presence gate
	await fakeSock.sendPresenceUpdate('available')
	await fakeSock.sendPresenceUpdate('composing')
	await fakeSock.sendPresenceUpdate('recording')
	await fakeSock.sendPresenceUpdate('unavailable')
	assert.deepEqual(sentPresence, ['unavailable'])

	// Inject two incoming messages: one from non-allowlisted, one from allowlisted
	await (acc as any).onMessage(
		{
			key: { id: 'm-hidden', remoteJid: '912222222222@s.whatsapp.net', fromMe: false },
			message: { conversation: 'hi hidden' },
			messageTimestamp: 1700000001
		},
		true
	)
	await (acc as any).onMessage(
		{
			key: { id: 'm-allow', remoteJid: '911111111111@s.whatsapp.net', fromMe: false },
			message: { conversation: 'hi allowed' },
			messageTimestamp: 1700000002
		},
		true
	)

	const r1 = await acc.markRead('912222222222@s.whatsapp.net')
	assert.equal(r1.local, 1)
	assert.equal(r1.receiptSent, false)
	assert.equal(sentReceipts.length, 0)

	const r2 = await acc.markRead('911111111111@s.whatsapp.net')
	assert.equal(r2.local, 1)
	assert.equal(r2.receiptSent, true)
	assert.equal(sentReceipts.length, 1)
	assert.equal(sentReceipts[0].type, 'read')
	assert.equal(privacyCalls, 1)

	// Second allowlisted read reuses cached privacy settings (no extra WA server query)
	await (acc as any).onMessage(
		{
			key: { id: 'm-allow-2', remoteJid: '911111111111@s.whatsapp.net', fromMe: false },
			message: { conversation: 'second' },
			messageTimestamp: 1700000003
		},
		true
	)
	await acc.markRead('911111111111@s.whatsapp.net')
	assert.equal(privacyCalls, 1)
	assert.equal(sentReceipts.length, 2)
})

// 3. Pillar 2: Stealth call filtering (blocklist, allowlist, studyMode off, never rejects)
await test('Pillar 2: Stealth call filtering supports blocklist/allowlist/study-off and never calls rejectCall', async () => {
	const pol = defaultPolicy()
	pol.studyMode = true
	pol.calls.mode = 'blocklist'
	pol.calls.blocklist = ['919999999999@s.whatsapp.net']
	const acc = new Account('p2', () => pol)
	let rejectCalled = false
	acc.sock = {
		signalRepository: { lidMapping: { getPNForLID: async () => null, getLIDForPN: async () => null } },
		rejectCall: async () => {
			rejectCalled = true
		}
	} as any

	const blocked = await acc.decideCall({ id: 'c1', from: '919999999999@s.whatsapp.net', date: new Date(), status: 'offer' } as any)
	assert.equal(blocked.allowed, false)

	const allowed = await acc.decideCall({ id: 'c2', from: '918888888888@s.whatsapp.net', date: new Date(), status: 'offer' } as any)
	assert.equal(allowed.allowed, true)

	pol.studyMode = false
	const offMode = await acc.decideCall({ id: 'c3', from: '919999999999@s.whatsapp.net', date: new Date(), status: 'offer' } as any)
	assert.equal(offMode.allowed, true)
	assert.equal(rejectCalled, false)
})

// 4. Pillar 3: Holding area + Anti-delete + View-once + Reactions + Restart persistence
await test('Pillar 3 + v2 features: Held chats stay silent; anti-delete, view-once, reactions, and ticks survive restart', async () => {
	const pol = defaultPolicy()
	pol.studyMode = true
	pol.holdChats = ['913333333333@s.whatsapp.net']
	const acc = new Account('p3', () => pol)

	// Held message should not enter inbox or bump knownChats
	await (acc as any).onMessage(
		{
			key: { id: 'held-1', remoteJid: '913333333333@s.whatsapp.net', fromMe: false },
			message: { conversation: 'distraction!' },
			messageTimestamp: 1700000100
		},
		true
	)
	assert.equal(acc.messages.get('913333333333@s.whatsapp.net')?.length ?? 0, 0)
	assert.equal(acc.held.get('913333333333@s.whatsapp.net')?.length, 1)
	assert.equal(acc.knownChats.has('913333333333@s.whatsapp.net'), false)

	// Normal message + revoke (anti-delete) + reaction
	await (acc as any).onMessage(
		{
			key: { id: 'msg-del', remoteJid: '914444444444@s.whatsapp.net', fromMe: false },
			message: { conversation: 'secret text before delete' },
			messageTimestamp: 1700000101
		},
		true
	)
	await (acc as any).onMessage(
		{
			key: { id: 'rev-1', remoteJid: '914444444444@s.whatsapp.net', fromMe: false },
			message: { protocolMessage: { type: 0, key: { id: 'msg-del', remoteJid: '914444444444@s.whatsapp.net' } } },
			messageTimestamp: 1700000102
		},
		true
	)
	await (acc as any).onMessage(
		{
			key: { id: 'react-1', remoteJid: '914444444444@s.whatsapp.net', fromMe: false },
			message: { reactionMessage: { key: { id: 'msg-del', remoteJid: '914444444444@s.whatsapp.net' }, text: '🔥' } },
			messageTimestamp: 1700000103
		},
		true
	)

	// View-once message
	await (acc as any).onMessage(
		{
			key: { id: 'msg-vo', remoteJid: '914444444444@s.whatsapp.net', fromMe: false },
			message: { viewOnceMessageV2: { message: { imageMessage: { caption: 'one-time pic' } } } },
			messageTimestamp: 1700000104
		},
		true
	)

	// Release held message
	assert.equal(acc.release(), 1)
	assert.equal(acc.messages.get('913333333333@s.whatsapp.net')?.length, 1)

	// Reload a brand-new Account instance from disk to verify persistence across restart
	const reloaded = new Account('p3', () => pol)
	const msgs = reloaded.messages.get('914444444444@s.whatsapp.net') ?? []
	const delMsg = msgs.find(m => m.id === 'msg-del')
	const voMsg = msgs.find(m => m.id === 'msg-vo')
	assert.ok(delMsg)
	assert.equal(delMsg.text, 'secret text before delete')
	assert.equal(delMsg.isDeleted, true)
	assert.equal(delMsg.reactions?.['914444444444@s.whatsapp.net'], '🔥')
	assert.ok(voMsg)
	assert.equal(voMsg.isViewOnce, true)
	assert.equal(voMsg.text, 'one-time pic')
	assert.equal(reloaded.messages.get('913333333333@s.whatsapp.net')?.length, 1)
})

// 5. Pillar 5: Multi-account isolation & local HTTP server authentication
await test('Pillar 5: Multi-account isolation and authenticated local HTTP server', async () => {
	const manager = new AccountManager()
	manager.registerAccount('personal', false)
	manager.registerAccount('study', false)
	manager.setCallMode('study', 'allowlist')
	manager.setCallMode('personal', 'blocklist')
	assert.equal(manager.policyView(manager.get('study')).callMode, 'allowlist')
	assert.equal(manager.policyView(manager.get('personal')).callMode, 'blocklist')

	const srv = await startServer(manager, { port: 0, webDir: path.resolve('dist/web') })
	try {
		// Unauthenticated request must be rejected
		const unauth = await fetch(`${srv.baseUrl}/api/accounts`, { method: 'POST', body: '{}' })
		assert.equal(unauth.status, 401)

		// Authenticated request succeeds and returns both isolated accounts
		const authed = await fetch(`${srv.baseUrl}/api/accounts`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', 'X-Auth-Token': srv.token },
			body: JSON.stringify({ args: [] })
		})
		assert.equal(authed.status, 200)
		const body = (await authed.json()) as { ok: boolean; data: any[] }
		assert.equal(body.ok, true)
		assert.deepEqual(body.data.map(a => a.id).sort(), ['personal', 'study'])

		// Static UI assets load cleanly
		for (const file of ['/', '/styles.css', '/app.js']) {
			const res = await fetch(`${srv.baseUrl}${file}`, { headers: { 'X-Auth-Token': srv.token } })
			assert.equal(res.status, 200, `Expected 200 for ${file}`)
		}
	} finally {
		await srv.close()
		await manager.shutdown()
	}
})

// 6. Incoming messages in one chat must stay ordered while a media download is pending.
await test('Incoming revoke and reaction wait for their media message without blocking other chats', async () => {
	const acc = new Account('ordering-test', defaultPolicy)
	const chat = '915555555556@s.whatsapp.net'
	const otherChat = '915555555557@s.whatsapp.net'
	let started!: () => void
	let release!: () => void
	const downloadStarted = new Promise<void>(resolve => (started = resolve))
	const downloadDone = new Promise<any>(resolve => {
		release = () => resolve({ kind: 'image', fileName: 'cached.png', mimetype: 'image/png' })
	})
	;(acc as any).downloadIncomingMedia = async (_m: unknown, inner: any) => {
		if (!inner.imageMessage) return undefined
		started()
		return downloadDone
	}

	const original = (acc as any).queueMessage(
		{ key: { id: 'slow-media', remoteJid: chat, fromMe: false }, message: { imageMessage: { caption: 'Notes' } } },
		true
	)
	await downloadStarted
	const revoke = (acc as any).queueMessage(
		{ key: { id: 'revoke', remoteJid: chat, fromMe: false }, message: { protocolMessage: { type: 0, key: { id: 'slow-media' } } } },
		true
	)
	const reaction = (acc as any).queueMessage(
		{ key: { id: 'reaction', remoteJid: chat, fromMe: false }, message: { reactionMessage: { key: { id: 'slow-media' }, text: '👍' } } },
		true
	)
	await (acc as any).queueMessage(
		{ key: { id: 'other-chat', remoteJid: otherChat, fromMe: false }, message: { conversation: 'Hello' } },
		true
	)
	assert.equal(acc.messages.get(otherChat)?.[0]?.text, 'Hello')
	assert.equal(acc.messages.get(chat), undefined)
	release()
	await Promise.all([original, revoke, reaction])
	const stored = acc.messages.get(chat)?.find(m => m.id === 'slow-media')
	assert.equal(stored?.isDeleted, true)
	assert.equal(stored?.reactions?.[chat], '👍')
})

// 7. Quote-reply + Two-way media (images, videos, audio, docs, SVG-as-doc) + /api/send-media
await test('Quote-reply & two-way media (sendText/sendMedia + /api/send-media + persistence)', async () => {
	const manager = new AccountManager()
	const acc = manager.registerAccount('media-test', false)
	const sentCalls: { jid: string; content: any; opts: any }[] = []
	let seq = 1
	acc.sock = {
		user: { id: '910000000000:1@s.whatsapp.net' },
		signalRepository: { lidMapping: { getPNForLID: async () => null, getLIDForPN: async () => null } },
		sendMessage: async (jid: string, content: any, opts: any) => {
			sentCalls.push({ jid, content, opts })
			return { key: { id: `sent-${seq++}`, remoteJid: jid, fromMe: true } }
		}
	} as any
	acc.state = 'open'

	const chat = '915555555555@s.whatsapp.net'
	await (acc as any).onMessage(
		{
			key: { id: 'orig-1', remoteJid: chat, fromMe: false },
			pushName: 'Riya',
			message: { conversation: 'Check https://example.com/notes.pdf' },
			messageTimestamp: 1700000200
		},
		true
	)

	// Incoming reply-to-quote message
	await (acc as any).onMessage(
		{
			key: { id: 'reply-in-1', remoteJid: chat, fromMe: false },
			pushName: 'Riya',
			message: {
				extendedTextMessage: {
					text: 'See page 2',
					contextInfo: {
						stanzaId: 'orig-1',
						quotedMessage: { conversation: 'Check https://example.com/notes.pdf' }
					}
				}
			},
			messageTimestamp: 1700000201
		},
		true
	)
	const inReply = acc.messages.get(chat)?.find(m => m.id === 'reply-in-1')
	assert.equal(inReply?.quoted?.id, 'orig-1')
	assert.equal(inReply?.quoted?.senderName, 'Riya')
	assert.equal(inReply?.quoted?.text, 'Check https://example.com/notes.pdf')

	// Outgoing text reply passes Baileys { quoted } option
	await manager.send('media-test', chat, 'Got it!', 'orig-1')
	assert.equal(sentCalls.length, 1)
	assert.equal(sentCalls[0].content.text, 'Got it!')
	assert.equal(sentCalls[0].opts?.quoted?.key?.id, 'orig-1')

	// Outgoing media over HTTP /api/send-media: image, PDF document, and SVG (must route as document, not inline image)
	const srv = await startServer(manager, { port: 0, webDir: path.resolve('dist/web') })
	try {
		const upload = async (fileName: string, mime: string, bytes: Buffer, caption = '', replyTo = '') => {
			// Same wire format as the web UI: JSON metadata, then the file bytes.
			const meta = Buffer.from(
				JSON.stringify({
					acc: 'media-test',
					chat,
					fileName,
					mimetype: mime,
					...(caption ? { caption } : {}),
					...(replyTo ? { replyTo } : {})
				})
			)
			const res = await fetch(`${srv.baseUrl}/api/send-media`, {
				method: 'POST',
				headers: { 'X-Auth-Token': srv.token, 'X-Meta-Length': String(meta.length) },
				body: Buffer.concat([meta, bytes])
			})
			const json = await res.json() as { ok: boolean; data?: { captionSent: boolean }; error?: string }
			assert.equal(res.status, 200, JSON.stringify(json))
			return json.data
		}

		await upload('photo.png', 'image/png', Buffer.from([137, 80, 78, 71]), 'My notes', 'orig-1')
		assert.ok(sentCalls[1].content.image)
		assert.equal(sentCalls[1].content.caption, 'My notes')
		assert.equal(sentCalls[1].opts?.quoted?.key?.id, 'orig-1')

		await upload('syllabus.pdf', 'application/pdf', Buffer.from('%PDF-1.4'), 'Syllabus')
		assert.ok(sentCalls[2].content.document)
		assert.equal(sentCalls[2].content.fileName, 'syllabus.pdf')

		await upload('vector.svg', 'image/svg+xml', Buffer.from('<svg></svg>'))
		assert.ok(sentCalls[3].content.document, 'SVG must be sent as document, never inline image')

		// Media is cached under a message id chosen before sending, so the echo upsert reuses it.
		assert.ok(sentCalls[1].opts?.messageId, 'sendMedia must pass a pre-generated messageId')

		// Formats WhatsApp can't show as photos go as documents.
		await upload('IMG_0001.heic', 'image/heic', Buffer.from([0, 0, 0, 24]))
		assert.ok(sentCalls[4].content.document, 'HEIC must be sent as document')

		// A long non-Latin caption no longer overflows the header size limit.
		await upload('notes.pdf', 'application/pdf', Buffer.from('%PDF-1.4'), 'नमस्ते'.repeat(400))
		assert.equal(sentCalls[5].content.caption, 'नमस्ते'.repeat(400))

		// Audio has no native WhatsApp caption field: send its caption as a following text message.
		const audioResult = await upload('lecture.mp3', 'audio/mpeg', Buffer.from([1, 2, 3]), 'Listen to this')
		assert.equal(audioResult?.captionSent, true)
		assert.ok(sentCalls[6].content.audio)
		assert.equal(sentCalls[7].content.text, 'Listen to this')

		// If that text send fails, report partial success so the UI retries only the caption.
		const normalSendMessage = acc.sock!.sendMessage
		acc.sock!.sendMessage = (async (...args: any[]) => {
			if (args[1]?.text === 'Retry this caption') throw new Error('caption send failed')
			return (normalSendMessage as any)(...args)
		}) as any
		const partial = await upload('second.mp3', 'audio/mpeg', Buffer.from([4, 5, 6]), 'Retry this caption')
		assert.equal(partial?.captionSent, false)
		assert.ok(sentCalls[8].content.audio)
		acc.sock!.sendMessage = normalSendMessage

		// Replying to a message we don't have fails loudly instead of sending without the quote.
		await assert.rejects(manager.send('media-test', chat, 'Hi', 'missing-id'), /no longer available/)
		assert.equal(sentCalls.length, 9)
	} finally {
		await srv.close()
		await manager.shutdown()
	}
})

// 8. View-once images can arrive in nested wrappers without a downloadable media key.
await test('Nested view-once image keeps its caption and embedded thumbnail', async () => {
	const acc = new Account('view-once-test', defaultPolicy)
	const chat = '916666666666@s.whatsapp.net'
	const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
	await (acc as any).queueMessage({
		key: { id: 'view-once-image', remoteJid: chat, fromMe: false },
		message: {
			deviceSentMessage: {
				message: {
					viewOnceMessageV2: {
						message: {
							imageMessage: {
								mimetype: 'image/jpeg',
								caption: 'one time photo',
								viewOnce: true,
								jpegThumbnail: jpeg
							}
						}
					}
				}
			}
		},
		messageTimestamp: 1700000300
	}, true)
	const saved = acc.messages.get(chat)?.find(m => m.id === 'view-once-image')
	assert.ok(saved)
	assert.equal(saved.isViewOnce, true)
	assert.equal(saved.text, 'one time photo')
	assert.equal(saved.media?.kind, 'image')
	assert.equal(saved.media?.mimetype, 'image/jpeg')
	assert.deepEqual(fs.readFileSync(path.join(acc.mediaDir, saved.media!.fileName)), jpeg)
})

// 9. Storage hardening: media LRU cache quota, baileys.log rotation, and getMessage retry lookup
await test('Storage hardening: media LRU quota, baileys.log rotation, and getMessage retry lookup', async () => {
	const pol = defaultPolicy()
	const acc = new Account('hardening-test', () => pol)
	const chat = '917777777777@s.whatsapp.net'

	// getMessage retry lookup keeps the original content when available.
	await (acc as any).onMessage(
		{
			key: { id: 'retry-1', remoteJid: chat, fromMe: true },
			message: { conversation: 'stored for retry' },
			messageTimestamp: 1700000400
		},
		true
	)
	assert.deepEqual(acc.lookupMessageForRetry({ id: 'retry-1', remoteJid: chat }), { conversation: 'stored for retry' })
	assert.equal(acc.lookupMessageForRetry({ id: 'missing-id', remoteJid: chat }), undefined)
	;(acc as any).retryMessages.clear()
	assert.deepEqual(acc.lookupMessageForRetry({ id: 'retry-1', remoteJid: chat }), { conversation: 'stored for retry' })
	// A retry naming that id from another chat (or with no chat) must not get its text.
	assert.equal(acc.lookupMessageForRetry({ id: 'retry-1', remoteJid: '918888888888@s.whatsapp.net' }), undefined)
	assert.equal(acc.lookupMessageForRetry({ id: 'retry-1' }), undefined)

	const originalMedia = { imageMessage: { mimetype: 'image/jpeg', caption: 'a photo' } }
	await (acc as any).onMessage(
		{
			key: { id: 'retry-media', remoteJid: chat, fromMe: true },
			message: originalMedia,
			messageTimestamp: 1700000401
		},
		true
	)
	assert.deepEqual(acc.lookupMessageForRetry({ id: 'retry-media', remoteJid: chat }), originalMedia)
	;(acc as any).retryMessages.clear()
	assert.equal(acc.lookupMessageForRetry({ id: 'retry-media', remoteJid: chat }), undefined)

	// Media LRU cache pruning: create 3 files of 100 bytes each with staggered mtimes, cap at 220 bytes
	fs.mkdirSync(acc.mediaDir, { recursive: true })
	const fOld = path.join(acc.mediaDir, 'old.jpg')
	const fMid = path.join(acc.mediaDir, 'mid.jpg')
	const fNew = path.join(acc.mediaDir, 'new.jpg')
	fs.writeFileSync(fOld, Buffer.alloc(100, 1))
	fs.writeFileSync(fMid, Buffer.alloc(100, 2))
	fs.writeFileSync(fNew, Buffer.alloc(100, 3))
	fs.utimesSync(fOld, 1000, 1000)
	fs.utimesSync(fMid, 2000, 2000)
	fs.utimesSync(fNew, 3000, 3000)
	const evicted = await acc.pruneMediaCache(220)
	assert.equal(evicted, 1)
	assert.equal(fs.existsSync(fOld), false)
	assert.equal(fs.existsSync(fMid), true)
	assert.equal(fs.existsSync(fNew), true)

	// Received one-time media are evicted last; evicted media is marked on its message.
	const fKept = path.join(acc.mediaDir, 'kept.jpg')
	const fGone = path.join(acc.mediaDir, 'gone.jpg')
	fs.writeFileSync(fKept, Buffer.alloc(100, 4))
	fs.writeFileSync(fGone, Buffer.alloc(100, 5))
	fs.utimesSync(fKept, 500, 500)
	fs.utimesSync(fGone, 600, 600)
	const media = (fileName: string) => ({ kind: 'image' as const, fileName, mimetype: 'image/jpeg' })
	const base = { chat, sender: chat, fromMe: false, text: '📷 Photo', ts: 1700000500, key: { remoteJid: chat }, readLocally: true }
	acc.messages.set(chat, [
		...(acc.messages.get(chat) ?? []),
		{ ...base, id: 'kept-msg', isViewOnce: true, media: media('kept.jpg') },
		{ ...base, id: 'gone-msg', media: media('gone.jpg') }
	])
	assert.equal(await acc.pruneMediaCache(220), 2) // gone.jpg, then mid.jpg; kept.jpg is protected
	assert.equal(fs.existsSync(fKept), true)
	assert.equal(fs.existsSync(fGone), false)
	const gone = acc.messages.get(chat)!.find(m => m.id === 'gone-msg')!
	assert.equal(gone.media, undefined)
	assert.equal(gone.mediaRemoved, true)
	assert.equal(fs.existsSync(fMid), false)
	assert.equal(fs.existsSync(fNew), true)

	assert.equal(await acc.pruneMediaCache(Number.NaN), 0)
	assert.equal(await acc.pruneMediaCache(), 0)
	assert.equal(fs.existsSync(fKept), true)
	assert.equal(fs.existsSync(fNew), true)

	// baileys.log rotation
	const logPath = path.join(tmpDir, 'accounts', 'hardening-test', 'baileys.log')
	fs.writeFileSync(logPath, Buffer.alloc(500, 65))
	assert.equal(acc.rotateLogIfLarge(), false)
	assert.equal(acc.rotateLogIfLarge(200), true)
	assert.equal(fs.existsSync(logPath), false)
	assert.equal(fs.existsSync(`${logPath}.1`), true)
})

const chat = '919111111111@s.whatsapp.net'
const other = '919222222222@s.whatsapp.net'
const now = Math.floor(Date.now() / 1000)
const incoming = (id: string, text: string, ts = now, remoteJid = chat) => ({
	key: { id, remoteJid, fromMe: false }, messageTimestamp: ts, message: { conversation: text }
})

await test('New link imports the last hour, merges LIDs, keeps contacts and persists unread state', async () => {
	const policy = defaultPolicy()
	const acc = new Account('recent', () => policy)
	const lid = '112233@lid'
	const events: unknown[] = []
	acc.on('message', m => events.push(m))
	await (acc as any).onMessage(incoming('pre', 'before mapping', now - 40, lid), false)
	const batch = {
		contacts: [{ id: lid, name: 'Test contact' }, { id: other, name: 'No messages' }],
		lidPnMappings: [{ lid, pn: chat }], chats: [{ id: lid, unreadCount: 1 }],
		messages: [incoming('new', 'latest', now, lid), incoming('edge', 'boundary', now - 3600),
			incoming('old', 'excluded', now - 3601)]
	}
	await (acc as any).importHistory(batch, now)
	await (acc as any).importHistory(batch, now)
	assert.deepEqual(acc.messages.get(chat)?.map(m => m.id), ['edge', 'pre', 'new'])
	assert.equal(acc.messages.has(lid), false)
	assert.equal(acc.contacts.size, 2)
	assert.equal(acc.displayName(chat), 'Test contact')
	assert.equal(events.length, 0)
	await acc.disconnect()
	const restored = new Account('recent', () => policy)
	assert.equal(restored.messages.get(chat)?.at(-1)?.readLocally, false)
	assert.equal(restored.messages.get(chat)?.[0].readLocally, true)
	await (restored as any).onMessage(incoming('live', 'live'), true)
	assert.equal(restored.messages.get(chat)?.length, 4)
	await restored.disconnect()
})

await test('Alerts are per account and opt-in. Filtering hides ads, keeps OTPs and can be disabled', async () => {
	const alerts: string[] = []
	const manager = new AccountManager({ onNotify: (_title, body) => alerts.push(body) })
	const acc = manager.registerAccount('alerts', false)
	await (acc as any).onMessage(incoming('quiet', 'no alert'), true)
	await manager.setListed('alerts', 'notify', chat, true)
	await (acc as any).onMessage(incoming('loud', 'one alert'), true)
	await (acc as any).onMessage(incoming('elsewhere', 'no alert', now, other), true)
	await manager.setListed('alerts', 'notify', other, true)
	await (acc as any).onMessage({ ...incoming('ad', 'Shop now', now, other), pushName: 'Lenskart' }, true)
	assert.deepEqual(alerts, ['one alert'])
	assert.deepEqual(manager.getMessages('alerts', other).map(m => m.id), ['elsewhere'])
	assert.deepEqual(manager.hiddenViews(acc).map(m => m.text), ['Shop now'])
	await (acc as any).onMessage({ ...incoming('otp', 'Your OTP is 1234', now, other), pushName: 'Lenskart' }, true)
	assert.equal(manager.getMessages('alerts', other).length, 2)
	assert.equal(alerts.length, 2)
	manager.setPromotions('alerts', false)
	assert.equal(manager.getMessages('alerts', other).length, 3)
	await manager.setListed('alerts', 'notify', chat, false)
	await (acc as any).onMessage(incoming('silent', 'off'), true)
	assert.equal(alerts.length, 2)
	await manager.shutdown()
})

function fakeConnection(acc: InstanceType<typeof Account>) {
	const sent: any[] = []
	acc.sock = {
		user: { id: '910000000000:1@s.whatsapp.net' },
		signalRepository: { lidMapping: { getLIDForPN: async () => null } },
		readMessages: async () => {},
		sendMessage: async (jid: string, content: any, opts: any) => {
			sent.push({ jid, content, opts })
			if (content.delete) return
			const key = { remoteJid: jid, fromMe: true, id: opts.messageId }
			const body = content.text ? { conversation: content.text } : content.image ?
				{ imageMessage: { caption: content.caption } } : { documentMessage: { fileName: content.fileName } }
			const msg = { key, messageTimestamp: Math.floor(Date.now() / 1000),
				message: content.viewOnce ? { viewOnceMessage: { message: body } } : body }
			await (acc as any).onMessage(msg, false)
			return msg
		}
	} as any
	acc.state = 'open'
	return sent
}

await test('A captionless photo stays in the chat list. A later revoke stub preserves the local copy', async () => {
	const manager = new AccountManager()
	const acc = manager.registerAccount('captionless', false)
	const key = { remoteJid: chat, id: 'picture', fromMe: false }
	await (acc as any).onMessage({ key, message: { imageMessage: { caption: '', jpegThumbnail: Buffer.from('preview') } } }, true)
	assert.equal((await manager.chatViews(acc))[0].lastText, '📷 Photo')
	const { WAMessageStubType } = await import('baileys')
	await (acc as any).onMessage({ key, messageStubType: WAMessageStubType.REVOKE }, false)
	const saved = manager.getMessages(acc.id, chat)[0]
	assert.equal(saved.isDeleted, true)
	assert.equal(saved.previewOnly, true)
	await assert.rejects(acc.forward(chat, key.id, other), /unavailable/)
	await manager.shutdown()
})

await test('Revokes before content, text and media forwarding, View Once, and owner-only deletion', async () => {
	const manager = new AccountManager()
	const acc = manager.registerAccount('actions', false)
	const sent = fakeConnection(acc)
	;(acc as any).markDeleted(chat, 'early')
	await (acc as any).onMessage(incoming('early', 'original'), true)
	assert.equal(manager.getMessages('actions', chat)[0].isDeleted, true)
	await assert.rejects(acc.deleteMessage(chat, 'early'), /your own/)
	await assert.rejects(acc.forward(other, 'early', chat), /unavailable/)
	await acc.forward(chat, 'early', other)
	assert.equal(sent[0].jid, other)
	assert.equal(sent[0].content.text, 'original')
	assert.ok(sent[0].content.contextInfo.isForwarded)
	const bytes = Buffer.from('test photo')
	await acc.sendMedia(chat, bytes, { fileName: 'pic.jpg', mimetype: 'image/jpeg', caption: 'photo', viewOnce: true })
	assert.ok(sent[1].content.viewOnce)
	const id = sent[1].opts.messageId
	assert.equal(acc.messages.get(chat)?.at(-1)?.isViewOnce, true)
	await acc.forward(chat, id, other)
	assert.deepEqual(sent[2].content.image, bytes)
	assert.equal(sent[2].content.caption, 'photo')
	assert.ok(!sent[2].content.viewOnce)
	await assert.rejects(acc.sendMedia(chat, bytes, { fileName: 'f.pdf', mimetype: 'application/pdf', viewOnce: true }), /View Once/)
	await acc.deleteMessage(chat, id)
	assert.equal(sent[3].content.delete.id, id)
	assert.equal(manager.getMessages('actions', chat).length, 1)
	assert.equal(acc.lookupMessageForRetry({ remoteJid: chat, id }), undefined)
	await manager.shutdown()
})

await test('Timers survive disable and restart, expire sent and read content and do not revive on replay', async () => {
	const manager = new AccountManager()
	const acc = manager.registerAccount('timers', false)
	const sent = fakeConnection(acc)
	const realNow = Date.now
	const base = now * 1000
	try {
		Date.now = () => base
		assert.throws(() => manager.setTimer('timers', chat, -1))
		manager.setTimer('timers', chat, 0.5)
		await acc.sendText(chat, 'timed outgoing')
		const id = sent[0].opts.messageId
		Date.now = () => base + 10000
		manager.setTimer('timers', chat, 0)
		acc.policy.holdChats.push(chat)
		await (acc as any).onMessage(incoming('held', 'earlier session', now + 2), true)
		acc.policy.holdChats = []
		await (acc as any).onMessage(incoming('normal', 'keep', now + 11), true)
		assert.equal(acc.held.get(chat)?.[0].expiresAt, base + 32000)
		assert.equal(acc.messages.get(chat)?.[0].expiresAt, base + 30000)
		assert.equal(acc.messages.get(chat)?.at(-1)?.expiresAt, undefined)
		await acc.disconnect()
		const restored = new Account('timers', () => acc.policy)
		const requests = fakeConnection(restored)
		Date.now = () => base + 33000
		;(restored as any).scheduleExpiry()
		await (restored as any).pendingRevokes
		assert.equal(requests.length, 1)
		assert.equal(requests[0].content.delete.id, id)
		assert.equal(restored.held.get(chat)?.length ?? 0, 0)
		assert.equal(restored.release(), 0)
		Date.now = () => base + 64000
		;(restored as any).scheduleExpiry()
		assert.deepEqual(restored.messages.get(chat)?.map(m => m.text), ['keep'])
		assert.equal(restored.lookupMessageForRetry({ id, remoteJid: chat }), undefined)
		await restored.disconnect()
		const again = new Account('timers', () => acc.policy)
		await (again as any).onMessage(incoming('held', 'replayed', now + 33), true)
		assert.deepEqual(again.messages.get(chat)?.map(m => m.text), ['keep'])
		await again.disconnect()
	} finally {
		Date.now = realNow
	}
})

await test('File delete-on-read waits for a read receipt, never delivery alone', async () => {
	const acc = new Account('onread', defaultPolicy)
	const sent = fakeConnection(acc)
	await acc.sendMedia(chat, Buffer.from('pdf'), { fileName: 'a.pdf', mimetype: 'application/pdf', deleteOnRead: true })
	const key = acc.messages.get(chat)![0].key
	;(acc as any).setStatus(key, 3)
	assert.equal(sent.length, 1)
	;(acc as any).setStatus(key, 4)
	await (acc as any).pendingRevokes
	assert.equal(sent[1].content.delete.id, key.id)
	assert.equal(acc.messages.get(chat)?.length, 0)
	await acc.disconnect()
})

await test('A deletion due while offline survives restarts and is sent once after reconnecting', async () => {
	const policy = defaultPolicy()
	policy.timers[chat] = [{ since: 0, minutes: 1 }]
	const acc = new Account('offline-revoke', () => policy)
	const sent = fakeConnection(acc)
	await acc.sendText(chat, 'timed')
	const id = sent[0].opts.messageId
	await acc.disconnect()
	const realNow = Date.now
	try {
		Date.now = () => realNow() + 120_000
		await new Account('offline-revoke', () => policy).disconnect() // expires locally, still offline
		const back = new Account('offline-revoke', () => policy)
		assert.equal(back.messages.get(chat)?.length ?? 0, 0)
		const requests = fakeConnection(back)
		const send = back.sock!.sendMessage
		back.sock!.sendMessage = (async () => { throw new Error('connection lost') }) as any
		;(back as any).scheduleExpiry()
		await (back as any).pendingRevokes
		back.sock!.sendMessage = send
			;(back as any).scheduleExpiry()
		await (back as any).pendingRevokes
		assert.equal(requests.length, 0)
		;(back as any).attempted.clear() // next connection
		;(back as any).scheduleExpiry()
		await (back as any).pendingRevokes
		assert.deepEqual(requests.map(r => r.content.delete.id), [id])
		await back.disconnect()
		assert.equal((new Account('offline-revoke', () => policy) as any).revokes.size, 0)
	} finally {
		Date.now = realNow
	}
})

await test('Late timed messages respect the original deadline, including unread messages', async () => {
	const policy = defaultPolicy()
	policy.timers[chat] = [{ since: 0, minutes: 1 }]
	const acc = new Account('late-timer', () => policy)
	await (acc as any).onMessage(incoming('late', 'sent an hour ago', now - 3600), true)
	await (acc as any).onMessage(incoming('seen', 'read on phone', now - 3600), false, true, false)
	assert.equal(acc.messages.get(chat)?.length ?? 0, 0)
	await acc.disconnect()
})

await test('A friend saved under a brand name is never filtered, and filtered messages stay viewable', async () => {
	const manager = new AccountManager()
	const acc = manager.registerAccount('promos', false)
	acc.upsertContacts([{ id: chat, name: 'Jio Sharma' }, { id: other, name: 'Jio Care', verifiedName: 'Jio' }])
	await (acc as any).onMessage({ ...incoming('friend', 'Call me, urgent'), pushName: 'Priya' }, true)
	await (acc as any).onMessage(incoming('brand', 'Recharge today', now, other), true)
	assert.equal(manager.getMessages('promos', chat).length, 1)
	assert.equal(manager.getMessages('promos', other).length, 0)
	assert.equal(manager.accountView(acc).hiddenCount, 1)
	assert.deepEqual(manager.hiddenViews(acc).map(m => m.text), ['Recharge today'])
	await manager.shutdown()
})

await test('A chat opened by its private ID counts as open after it is linked to a phone number', async () => {
	const alerts: string[] = []
	const manager = new AccountManager({ onNotify: (_t, body) => alerts.push(body), isFocused: () => true })
	const acc = manager.registerAccount('mapping', false)
	const lid = '445566@lid'
	await (acc as any).onMessage(incoming('before', 'hi', now, lid), true)
	manager.setFocus('tab', 'mapping', lid)
	let refreshed = false
	acc.on('contacts-updated', () => (refreshed = true))
	acc.upsertContacts([{ id: lid, lid, phoneNumber: chat }])
	assert.ok(refreshed)
	await manager.setListed('mapping', 'notify', chat, true)
	await (acc as any).onMessage(incoming('after', 'reply'), true)
	assert.equal((await manager.chatView(acc, lid)).jid, chat)
	assert.equal((await manager.chatView(acc, lid)).unread, 2)
	await manager.visibleMessages('mapping', lid, ['before', 'after'])
	assert.equal((await manager.chatView(acc, lid)).unread, 0)
	assert.deepEqual(alerts, [])
	await manager.shutdown()
})

await test('An account picture is saved per account, can be cleared, and only accepts small images', async () => {
	const manager = new AccountManager()
	manager.registerAccount('pic-a', false)
	manager.registerAccount('pic-b', false)
	const picture = 'data:image/webp;base64,UklGRg=='
	manager.setPicture('pic-a', picture)
	for (const bad of ['data:image/svg+xml;base64,PHN2Zz4=', 'https://example.com/a.png', 'data:image/png;base64,' + 'A'.repeat(100_000), 5]) {
		assert.throws(() => manager.setPicture('pic-a', bad as any), /Invalid picture/)
	}
	const restarted = new AccountManager()
	assert.equal(restarted.accountView(restarted.registerAccount('pic-a', false)).picture, picture)
	assert.equal(restarted.accountView(restarted.registerAccount('pic-b', false)).picture, undefined)
	restarted.setPicture('pic-a', null)
	assert.equal(new AccountManager().policyFor('pic-a').picture, undefined)
	await manager.shutdown()
	await restarted.shutdown()
})

await test('Malformed requests get an error and never stop the server', async () => {
	const manager = new AccountManager()
	const srv = await startServer(manager, { port: 0, webDir: path.resolve('dist/web') })
	const get = (url: string, headers = {}) => new Promise<number>((resolve, reject) => {
		http.get({ host: '127.0.0.1', port: srv.port, path: url, headers }, res => { res.resume(); resolve(res.statusCode!) }).on('error', reject)
	})
	assert.equal(await get('//'), 400)
	assert.equal(await get('/', { Cookie: 'x=100%' }), 401)
	assert.equal(await get('/', { Cookie: `x=100%; swa_token=${srv.token}` }), 200)
	await srv.close()
})

await test('Unlink deletes the login keys. An offline account can be removed, a connected one cannot', async () => {
	const manager = new AccountManager()
	const login = (id: string) => {
		const acc = manager.registerAccount(id, false)
		const auth = path.join(tmpDir, 'accounts', id, 'auth')
		fs.mkdirSync(auth, { recursive: true })
		fs.writeFileSync(path.join(auth, 'creds.json'), '{}')
		return { acc, auth }
	}
	const { acc, auth } = login('unlink')
	fakeConnection(acc)
	await assert.rejects(manager.forget('unlink'), /Unlink it first/)
	;(acc.sock as any).logout = async () => { throw new Error('no network') }
	await assert.rejects(manager.logout('unlink'), /no network/)
	assert.ok(fs.existsSync(auth), 'a failed unlink keeps the login so it can be retried')
	;(acc.sock as any).logout = async () => {}
	await manager.logout('unlink')
	assert.equal(acc.state, 'logged-out')
	assert.equal(fs.existsSync(auth), false)
	await manager.forget('unlink')
	login('offline')
	await manager.forget('offline')
	assert.equal(fs.existsSync(path.join(tmpDir, 'accounts', 'offline')), false)
	await manager.shutdown()
})

await test('Old queued calls are logged without ringing. Live and just-missed ones still alert', async () => {
	const acc = new Account('late-calls', defaultPolicy)
	const rang: string[] = []
	acc.on('call', c => rang.push(c.callId))
	const offer = (id: string, ageMs: number, offline: boolean) =>
		(acc as any).onCall({ id, from: chat, status: 'offer', date: new Date(Date.now() - ageMs), offline })
	await offer('old', 3_600_000, true)
	await offer('recent', 5_000, true)
	await offer('live-clock-skew', 120_000, false)
	assert.deepEqual(rang, ['recent', 'live-clock-skew'])
	assert.equal(acc.log.read('calls').length, 3)
	await acc.disconnect()
})

await test('Masked names yield to real profile names and remain isolated across accounts and restarts', async () => {
	const m = new AccountManager()
	const a = m.registerAccount('Names', false)
	const b = m.registerAccount('NamesB', false)
	assert.throws(() => m.registerAccount('names', false), /already exists/)
	assert.throws(() => m.registerAccount('constructor', false))
	;(a as any).bindOwner(chat)
	assert.throws(() => (a as any).bindOwner(other), /another number/)
	a.upsertContacts([{ id: chat, name: '+91•••••••00', notify: 'Example One' }])
	b.upsertContacts([{ id: chat, name: 'Saved One', notify: 'Example One' }])
	assert.equal(m.contactViews(a)[0].name, 'Example One')
	assert.equal(m.contactViews(a)[0].saved, false)
	assert.equal(b.displayName(chat), 'Saved One')
	await (b as any).importHistory({ contacts: [], chats: [{id: chat, name: 'Nickname'}], messages: [] }, now)
	assert.equal(b.displayName(chat), 'Saved One')
	b.upsertContacts([{ id: chat, name: '' }])
	assert.equal(b.displayName(chat), 'Example One')
	fakeConnection(a)
	;(a.sock as any).groupFetchAllParticipating = async () => ({ one: { id: '123@g.us', subject: 'Old' } })
	await a.syncGroups(true)
	;(a.sock as any).groupFetchAllParticipating = async () => ({})
	assert.equal((await a.syncGroups(true)).after, 0)
	await m.shutdown()
	const file = path.join(tmpDir, 'accounts', 'Names', 'contacts.json')
	fs.writeFileSync(file, JSON.stringify([{ jid: chat, name: '+91······00', notify: 'Existing name' }]))
	const restored = new Account('Names', defaultPolicy)
	assert.equal(restored.displayName(chat), 'Existing name')
	await restored.disconnect()
})

await test('401 unread messages stay accessible. Only explicit visible IDs clear, and tab blur is scoped', async () => {
	const alerts: string[] = []
	const m = new AccountManager({onNotify: (_title, body) => alerts.push(body)})
	const a = m.registerAccount('pages', false)
	const messages = Array.from({length: 401}, (_, i) => incoming('x'+i, String(i), now - i))
	await (a as any).importHistory({chats: [{id: chat, unreadCount: 401}], messages, contacts: []}, now)
	const page = m.getMessages(a.id, chat)
	assert.equal(page.length, 400)
	assert.equal(m.getMessages(a.id, chat, 800).length, 401)
	m.setFocus('A', a.id, chat)
	m.setFocus('B', a.id, other)
	m.setFocus('A')
	assert.equal(m.accountView(a).unread, 401)
	await m.visibleMessages(a.id, chat, page.map(x => x.id))
	assert.equal(m.accountView(a).unread, 1)
	a.policy.notifyChats.push(chat, other)
	await (a as any).onMessage(incoming('onB', 'visible', now, other), true)
	await (a as any).onMessage(incoming('onA', 'background'), true)
	assert.deepEqual(alerts, ['background'])
	assert.equal(m.accountView(a).unread, 3)
	await m.shutdown()
})

await test('Read privacy lookup fails closed and retries. Private sync never reports public blue ticks', async () => {
	const policy = defaultPolicy()
	policy.receiptAllowlist = [chat]
	const a = new Account('privacy', () => policy)
	fakeConnection(a)
	const types: string[] = []
	let count = 0
	Object.assign(a.sock!, {
		sendReceipts: async (_keys: unknown, type: string) => types.push(type),
		sendReceipt() {}, sendPresenceUpdate() {},
		fetchPrivacySettings: async () => {
			if (!count++) throw new Error('offline')
			return { readreceipts: 'none' }
		}
	})
	;(a as any).installReceiptGate(a.sock)
	for (const id of ['one', 'two']) {
		await (a as any).onMessage(incoming(id, 'read'), true)
		assert.equal((await a.markRead(chat)).receiptSent, false)
	}
	assert.equal(count, 2)
	assert.deepEqual(types, ['read-self', 'read-self'])
	await a.disconnect()
})

await test('One-shot text uses text and waits five seconds after the first read, including restart and LID resolution', async () => {
	const manager = new AccountManager()
	const a = manager.registerAccount('once-text', false)
	const sent = fakeConnection(a)
	const lid = '334455@lid'
	const real = Date.now
	const start = now * 1000
	try {
		Date.now = () => start
		;(a.sock as any).sendMessage = async (jid: string, content: any, opts: any) => {
			sent.push({jid, content, opts})
			const key = {fromMe: true, remoteJid: lid, remoteJidAlt: chat, id: opts.messageId}
			;(a as any).setStatus(key, 3)
			return {key, messageTimestamp: now, message: {conversation: content.text}}
		}
		await manager.send(a.id, lid, 'test', undefined, true)
		assert.deepEqual(sent[0].content, {text: 'test'})
		const initial = a.messages.get(chat)![0]
		assert.equal(initial.status, 'delivered')
		assert.equal(initial.readDelay, 5000)
		Date.now = () => start + 60000
		;(a as any).setStatus(initial.key, 4)
		await a.disconnect()
		Date.now = () => start + 64999
		const b = new Account(a.id, () => a.policy)
		const out = fakeConnection(b)
		;(b as any).setStatus(initial.key, 5)
		assert.equal(b.messages.get(chat)?.length, 1)
		assert.equal(out.length, 0)
		Date.now = () => start + 65000
		;(b as any).scheduleExpiry()
		await (b as any).pendingRevokes
		assert.equal(out[0].content.delete.id, initial.id)
		assert.equal(b.messages.get(chat)?.length, 0)
		await b.disconnect()
	} finally {
		Date.now = real
		await manager.shutdown()
	}
})

await test('Group info separates readers from members lacking receipts and excludes the sender', async () => {
	const a = new Account('group-info', defaultPolicy)
	fakeConnection(a)
	const group = '456789@g.us'
	const lid = '99999@lid'
	a.upsertContacts([{id: chat, lid, name: 'Alice'}, {id: other, name: 'Bob'}])
	a.groups.set(group, {jid: group, subject: 'Study', participantCount: 3})
	;(a.sock as any).groupMetadata = async () => ({participants: [{id: a.sock!.user!.id}, {id: chat}, {id: other}]})
	await a.sendText(group, 'team')
	const msg = a.messages.get(group)![0]
	;(a as any).recordReceipt(msg.key, {userJid: lid, readTimestamp: now})
	;(a as any).recordReceipt(msg.key, {userJid: other, receiptTimestamp: now})
	assert.deepEqual(await a.groupReads(group, msg.id), {read: ['Alice'], waiting: ['Bob']})
	assert.equal(msg.status, 'delivered')
	;(a as any).recordReceipt(msg.key, {userJid: other, readTimestamp: now})
	assert.equal(msg.status, 'read')
	await assert.rejects(a.groupReads(group, 'missing'))
	await a.disconnect()
})

await test('Editing updates the original, resets ticks and persists. Older messages can be hidden here', async () => {
	const a = new Account('editing', defaultPolicy)
	fakeConnection(a)
	await a.sendText(chat, 'before')
	const m = a.messages.get(chat)![0]
	;(a as any).setStatus(m.key, 4)
	let payload: any
	;(a.sock as any).sendMessage = async (_jid: string, content: any) => {payload = content}
	await a.editMessage(chat, m.id, 'after')
	assert.equal(payload.edit.id, m.id)
	assert.equal(m.text, 'after')
	assert.equal(m.status, 'sent')
	await a.disconnect()
	const b = new Account('editing', defaultPolicy)
	const edited = b.messages.get(chat)![0]
	assert.equal(edited.text, 'after')
	assert.equal(edited.edited, true)
	edited.ts -= 200000
	const removal = fakeConnection(b)
	await assert.rejects(b.editMessage(chat, m.id, 'old'), /closed/)
	await b.deleteMessage(chat, edited.id)
	assert.equal(removal[0].content.delete.id, edited.id)
	await (b as any).onMessage(incoming('local', 'for removal', now - 200000), false)
	b.hideLocal(chat, 'local')
	await b.disconnect()
	const restored = new Account('editing', defaultPolicy)
	assert.equal(restored.visible(restored.messages.get(chat)!.find(m => m.id === 'local')!), false)
	assert.equal(restored.visible(restored.messages.get(chat)!.find(m => m.id === edited.id)!), false)
	await restored.disconnect()
})

await test('View Once placeholders stay visible. A later complete event upgrades a single bubble', async () => {
	const m = new AccountManager()
	const a = m.registerAccount('placeholder', false)
	const key = {id: 'vo', remoteJid: chat, fromMe: false}
	await (a as any).queueMessage({key, message: {viewOnceMessageV2: {message: {placeholderMessage: {type: 0}}}}}, true)
	assert.equal(m.getMessages(a.id, chat)[0].isViewOnce, true)
	assert.match(m.getMessages(a.id, chat)[0].text, /phone/)
	;(a as any).downloadIncomingMedia = async (_: unknown, body: any) => body.imageMessage && ({kind: 'image', fileName: 'full.jpg', mimetype: 'image/jpeg', size: 123})
	await (a as any).queueMessage({key, message: {imageMessage: {caption: 'complete'}}}, true)
	const rows = m.getMessages(a.id, chat)
	assert.equal(rows.length, 1)
	assert.equal(rows[0].media?.size, 123)
	assert.equal(rows[0].isViewOnce, true)
	await (a as any).queueMessage({key: {...key, id: 'poll'}, message: {pollCreationMessage: {name: 'test'}}}, true)
	assert.equal(m.getMessages(a.id, chat)[1].canForward, false)
	await m.shutdown()
})

fs.rmSync(tmpDir, { recursive: true, force: true })
console.log(`\nAll ${passed} verification checks passed!`)
