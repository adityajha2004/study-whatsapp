import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import type { AccountManager } from './manager.js'

export interface ServerOptions {
	port: number
	webDir: string
}

export interface RunningServer {
	server: http.Server
	port: number
	token: string
	baseUrl: string
	authUrl: string
	close: () => Promise<void>
}

const MIME: Record<string, string> = {
	'.html': 'text/html; charset=utf-8',
	'.css': 'text/css; charset=utf-8',
	'.js': 'application/javascript; charset=utf-8',
	'.json': 'application/json; charset=utf-8',
	'.svg': 'image/svg+xml',
	'.png': 'image/png',
	'.jpg': 'image/jpeg',
	'.jpeg': 'image/jpeg',
	'.webp': 'image/webp',
	'.gif': 'image/gif',
	'.mp4': 'video/mp4',
	'.webm': 'video/webm',
	'.ogg': 'audio/ogg',
	'.mp3': 'audio/mpeg',
	'.m4a': 'audio/mp4',
	'.pdf': 'application/pdf'
}

/** Media types safe to render inline from /api/media. Never HTML, SVG or other scriptable types. */
const INLINE_MEDIA = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.mp4', '.webm', '.ogg', '.mp3', '.m4a'])

function parseCookies(header?: string): Record<string, string> {
	const out: Record<string, string> = {}
	if (!header) return out
	for (const part of header.split(';')) {
		const i = part.indexOf('=')
		if (i < 0) continue
		out[part.slice(0, i).trim()] = part.slice(i + 1).trim()
	}
	return out
}

async function readJsonBody(req: http.IncomingMessage): Promise<any> {
	const chunks: Buffer[] = []
	let total = 0
	for await (const chunk of req) {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
		total += buf.length
		if (total > 1024 * 1024) throw new Error('Request body too large')
		chunks.push(buf)
	}
	if (!chunks.length) return {}
	return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function sendJson(res: http.ServerResponse, status: number, data: unknown) {
	const body = JSON.stringify(data)
	res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
	res.end(body)
}

export async function startServer(manager: AccountManager, opts: ServerOptions): Promise<RunningServer> {
	const token = crypto.randomBytes(24).toString('hex')
	const sseClients = new Set<http.ServerResponse>()

	const onUiEvent = ({ event, payload }: { event: string; payload: unknown }) => {
		const msg = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`
		for (const client of sseClients) {
			try {
				client.write(msg)
			} catch {
				sseClients.delete(client)
			}
		}
	}
	manager.on('ui-event', onUiEvent)

	const heartbeat = setInterval(() => {
		for (const client of sseClients) {
			try {
				client.write(': ping\n\n')
			} catch {
				sseClients.delete(client)
			}
		}
	}, 20_000)

	const isAuthed = (req: http.IncomingMessage, url: URL): boolean => {
		const cookies = parseCookies(req.headers.cookie)
		if (cookies['swa_token'] === token) return true
		if (req.headers['x-auth-token'] === token) return true
		if (url.searchParams.get('token') === token) return true
		return false
	}

	const handle = async (req: http.IncomingMessage, res: http.ServerResponse) => {
		const url = new URL(req.url ?? '/', 'http://127.0.0.1')
		const method = req.method ?? 'GET'

		// Exchange one-time URL token for an HttpOnly SameSite=Strict cookie and redirect cleanly.
		if (method === 'GET' && url.pathname === '/' && url.searchParams.get('token') === token) {
			res.writeHead(302, {
				'Set-Cookie': `swa_token=${token}; HttpOnly; SameSite=Strict; Path=/`,
				Location: '/'
			})
			res.end()
			return
		}

		if (!isAuthed(req, url)) {
			res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' })
			res.end('Unauthorized. Open WhatsApp X via the tokenized link printed in your terminal.')
			return
		}

		// SSE real-time event stream.
		if (method === 'GET' && url.pathname === '/api/events') {
			res.writeHead(200, {
				'Content-Type': 'text/event-stream',
				'Cache-Control': 'no-cache',
				Connection: 'keep-alive'
			})
			res.write(': connected\n\n')
			sseClients.add(res)
			req.on('close', () => {
				sseClients.delete(res)
				// No UI left open: nobody is looking at a chat, so stop auto-reading new messages.
				if (sseClients.size === 0) void manager.setFocus('')
			})
			return
		}

		// Local media streaming with Range support for video/audio seeking.
		const mediaMatch = url.pathname.match(/^\/api\/media\/([^/]+)\/([^/]+)$/)
		if (method === 'GET' && mediaMatch) {
			try {
				const accId = decodeURIComponent(mediaMatch[1])
				const fileName = path.basename(decodeURIComponent(mediaMatch[2]))
				const acc = manager.get(accId)
				const filePath = path.join(acc.mediaDir, fileName)
				if (!fs.existsSync(filePath)) {
					res.writeHead(404)
					res.end('Not found')
					return
				}
				const stat = fs.statSync(filePath)
				const ext = path.extname(fileName).toLowerCase()
				// Only plain image/audio/video play inline; anything else (e.g. a sender-named .html/.svg)
				// is a download, so it can never run as a page on this origin.
				const inline = INLINE_MEDIA.has(ext)
				const contentType = (inline && MIME[ext]) || 'application/octet-stream'
				const safety = {
					'X-Content-Type-Options': 'nosniff',
					...(inline ? {} : { 'Content-Disposition': 'attachment' })
				}
				const range = req.headers.range
				if (range) {
					const m = range.match(/bytes=(\d+)-(\d*)/)
					const start = m ? Number(m[1]) : 0
					const end = m && m[2] ? Math.min(Number(m[2]), stat.size - 1) : stat.size - 1
					if (start >= stat.size || start > end) {
						res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` })
						res.end()
						return
					}
					res.writeHead(206, {
						'Content-Range': `bytes ${start}-${end}/${stat.size}`,
						'Accept-Ranges': 'bytes',
						'Content-Length': end - start + 1,
						'Content-Type': contentType,
						'Cache-Control': 'no-store',
						...safety
					})
					fs.createReadStream(filePath, { start, end }).pipe(res)
				} else {
					res.writeHead(200, {
						'Content-Length': stat.size,
						'Accept-Ranges': 'bytes',
						'Content-Type': contentType,
						'Cache-Control': 'no-store',
						...safety
					})
					fs.createReadStream(filePath).pipe(res)
				}
			} catch (e: any) {
				res.writeHead(404)
				res.end(e?.message ?? 'Not found')
			}
			return
		}

		// Raw binary media upload: POST /api/send-media (up to 25 MB, zero base64 bloat).
		// Body = UTF-8 JSON metadata ({ acc, chat, fileName, mimetype, caption?, replyTo? }) followed by the
		// file bytes; X-Meta-Length gives the JSON's byte length. Metadata stays out of headers so a long
		// caption can't hit Node's header size limit.
		if (method === 'POST' && url.pathname === '/api/send-media') {
			try {
				const metaLen = Number(req.headers['x-meta-length'])
				const MAX_META = 1024 * 1024
				if (!Number.isInteger(metaLen) || metaLen <= 0 || metaLen > MAX_META) throw new Error('Missing or invalid X-Meta-Length header.')
				const chunks: Buffer[] = []
				let total = 0
				const MAX_UPLOAD = 25 * 1024 * 1024 + metaLen
				for await (const chunk of req) {
					const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
					total += buf.length
					if (total > MAX_UPLOAD) throw new Error('File exceeds the 25 MB upload limit.')
					chunks.push(buf)
				}
				const body = Buffer.concat(chunks)
				if (body.length < metaLen) throw new Error('Upload is shorter than its metadata.')
				const meta = JSON.parse(body.subarray(0, metaLen).toString('utf8'))
				const str = (v: unknown) => (typeof v === 'string' ? v : '')
				const accId = str(meta.acc)
				const chat = str(meta.chat)
				const fileName = str(meta.fileName) || 'file'
				const mimetype = str(meta.mimetype) || 'application/octet-stream'
				const caption = str(meta.caption) || undefined
				const replyToId = str(meta.replyTo) || undefined
				if (!accId || !chat) throw new Error('Missing account or chat.')
				const result = await manager.sendMedia(accId, chat, body.subarray(metaLen), { fileName, mimetype, caption, replyToId,
					viewOnce: meta.viewOnce === true, deleteOnRead: meta.deleteOnRead === true })
				sendJson(res, 200, { ok: true, data: result })
			} catch (e: any) {
				sendJson(res, 400, { ok: false, error: e?.message ?? String(e) })
			}
			return
		}

		// RPC-style JSON API: POST /api/<method> with { args: [...] }
		if (method === 'POST' && url.pathname.startsWith('/api/')) {
			const action = url.pathname.slice('/api/'.length)
			try {
				const body = await readJsonBody(req)
				const args: any[] = Array.isArray(body?.args) ? body.args : []
				const result = await dispatch(manager, action, args)
				sendJson(res, 200, { ok: true, data: result ?? null })
			} catch (e: any) {
				sendJson(res, 400, { ok: false, error: e?.message ?? String(e) })
			}
			return
		}

		// Static web UI files.
		if (method === 'GET') {
			const rel = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '')
			const safe = path.normalize(rel).replace(/^(\.\.(\/|\\|$))+/, '')
			const full = path.join(opts.webDir, safe)
			if (full.startsWith(opts.webDir) && fs.existsSync(full) && fs.statSync(full).isFile()) {
				const ext = path.extname(full).toLowerCase()
				res.writeHead(200, {
					'Content-Type': MIME[ext] ?? 'application/octet-stream',
					'Cache-Control': 'no-store'
				})
				fs.createReadStream(full).pipe(res)
				return
			}
		}

		res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
		res.end('Not found')
	}
	// A malformed request must never become an unhandled rejection: that would stop the whole app.
	const server = http.createServer((req, res) => {
		handle(req, res).catch(() => {
			if (!res.headersSent) res.writeHead(400)
			res.end()
		})
	})

	await new Promise<void>((resolve, reject) => {
		server.once('error', reject)
		server.listen(opts.port, '127.0.0.1', () => resolve())
	})

	const actualPort = (server.address() as AddressInfo).port
	const baseUrl = `http://127.0.0.1:${actualPort}`
	const authUrl = `${baseUrl}/?token=${token}`

	return {
		server,
		port: actualPort,
		token,
		baseUrl,
		authUrl,
		close: async () => {
			clearInterval(heartbeat)
			manager.off('ui-event', onUiEvent)
			for (const c of sseClients) c.end()
			sseClients.clear()
			await new Promise<void>(resolve => server.close(() => resolve()))
		}
	}
}

async function dispatch(m: AccountManager, action: string, args: any[]): Promise<unknown> {
	switch (action) {
		case 'accounts':
			return m.listAccounts()
		case 'addAccount':
			return m.addAccount(args[0])
		case 'relink':
			return m.relink(args[0])
		case 'logout':
			return m.logout(args[0])
		case 'forget':
			return m.forget(args[0])
		case 'currentQr':
			return m.getCurrentQr(args[0])
		case 'chats':
			return m.chatViews(m.get(args[0]))
		case 'chat':
			return m.chatView(m.get(args[0]), args[1])
		case 'contacts':
			return m.contactViews(m.get(args[0]))
		case 'groups':
			return m.groupViews(m.get(args[0]))
		case 'hidden':
			return m.hiddenViews(m.get(args[0]))
		case 'syncContacts':
			return m.get(args[0]).syncContacts()
		case 'syncGroups':
			return m.get(args[0]).syncGroups(true)
		case 'messages':
			return m.getMessages(args[0], args[1], args[2])
		case 'setFocus':
			return m.setFocus(args[0], args[1], args[2])
		case 'visibleMessages':
			return m.visibleMessages(args[0], args[1], args[2])
		case 'send':
			return m.send(args[0], args[1], args[2], args[3], args[4] === true)
		case 'editMessage':
			return m.get(args[0]).editMessage(args[1], args[2], args[3])
		case 'hideLocal':
			return m.get(args[0]).hideLocal(args[1], args[2])
		case 'groupReads':
			return m.get(args[0]).groupReads(args[1], args[2])
		case 'testAlert':
			return m.testAlert()
		case 'resolveChat':
			return m.resolveChat(args[0], args[1])
		case 'policy':
			return m.policyView(m.get(args[0]))
		case 'setListed':
			return m.setListed(args[0], args[1], args[2], args[3])
		case 'setCallMode':
			return m.setCallMode(args[0], args[1])
		case 'setAllowUnknown':
			return m.setAllowUnknown(args[0], args[1])
		case 'setPromotions':
			return m.setPromotions(args[0], args[1])
		case 'setPicture':
			return m.setPicture(args[0], args[1])
		case 'setTimer':
			return m.setTimer(args[0], args[1], args[2])
		case 'forward':
			return m.get(args[0]).forward(args[1], args[2], args[3])
		case 'deleteMessage':
			return m.get(args[0]).deleteMessage(args[1], args[2])
		case 'setStudy':
			return m.setStudy(args[0], args[1])
		case 'calls':
			return m.getCalls(args[0])
		case 'receipts':
			return m.getReceipts(args[0])
		case 'release':
			return m.release(args[0], args[1])
		default:
			throw new Error(`Unknown API method "${action}"`)
	}
}
