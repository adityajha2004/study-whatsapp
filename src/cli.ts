import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import qrcode from 'qrcode-terminal'
import { Account, type StoredMessage } from './account.js'
import { acquireDataLock, DATA_DIR, checkProfile, defaultPolicy, loadPolicy, savePolicy, toJid, type AccountPolicy } from './policy.js'

try {
	acquireDataLock('command-line client')
} catch (e) {
	console.error((e as Error).message)
	process.exit(1)
}

const policy = loadPolicy()
const accounts = new Map<string, Account>()
let current: Account | undefined
let lastChatList: string[] = []
let blockedCalls = 0
let heldCount = 0

const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
const prompt = () => {
	const tag = current ? `${current.id}${current.state === 'open' ? '' : `:${current.state}`}` : 'no account'
	const extra = [blockedCalls ? `${blockedCalls} blocked call(s)` : '', heldCount ? `${heldCount} held` : '']
		.filter(Boolean)
		.join(', ')
	rl.setPrompt(`[${tag}${extra ? ` | ${extra}` : ''}]> `)
	rl.prompt(true)
}
const say = (s: string) => {
	readline.clearLine(process.stdout, 0)
	readline.cursorTo(process.stdout, 0)
	console.log(s)
	prompt()
}

function policyFor(id: string): AccountPolicy {
	return (policy.accounts[id] ??= defaultPolicy())
}

function addAccount(id: string) {
	if (accounts.has(id)) return accounts.get(id)!
	checkProfile(id, accounts.keys())
	policyFor(id)
	savePolicy(policy)
	const acc = new Account(id, () => policyFor(id))
	acc.on('status', s => say(`[${id}] ${s}`))
	acc.on('qr', (qr: string) => qrcode.generate(qr, { small: true }))
	acc.on('message', (m: StoredMessage) => {
		const where = acc.displayName(m.chat)
		const who = m.chat.endsWith('@g.us') ? ` · ${m.pushName ?? m.sender.split('@')[0]}` : ''
		say(`[${id}] ✉ ${where}${who}: ${m.text.slice(0, 80)}`)
	})
	acc.on('self-read', (chat: string) =>
		say(`[${id}] ⚠ Your phone/another device just sent a read receipt in ${acc.displayName(chat)} — this client can't undo that.`)
	)
	acc.on('held', () => {
		heldCount++
		prompt() // silent: only the prompt counter changes
	})
	acc.on('call', a => say(`\x07[${id}] 📞 INCOMING ${a.isVideo ? 'VIDEO ' : ''}CALL from ${acc.displayName(a.from)} (${a.reason}). Answer on your phone.`))
	acc.on('blocked-call', () => {
		blockedCalls++
		prompt() // silent notification: counter only, details via `calls`
	})
	accounts.set(id, acc)
	current ??= acc
	acc.connect().catch(e => say(`[${id}] failed to start: ${e}`))
	return acc
}

function need(): Account {
	if (!current) throw new Error('No account selected. Use `add <name>` first.')
	return current
}

function resolveChat(acc: Account, arg?: string): string {
	if (!arg) throw new Error('Give a chat number from `chats`, a phone number, or a JID.')
	if (/^\d{1,3}$/.test(arg)) {
		if (lastChatList[+arg - 1]) return lastChatList[+arg - 1]
		throw new Error(`No chat #${arg}. Run \`chats\` first, or give the full number with country code (e.g. 919876543210).`)
	}
	if (!/[\d@]/.test(arg)) throw new Error(`"${arg}" isn't a number. Use the real phone number with country code (e.g. 919876543210) or a chat number from \`chats\`.`)
	return toJid(arg)
}

/** Add/remove a contact in a policy list in every form we know (phone number and LID). */
async function editList(acc: Account, list: string[], arg: string | undefined, add: boolean) {
	const ids = await acc.identities(resolveChat(acc, arg))
	for (const j of ids) {
		const i = list.indexOf(j)
		if (add && i < 0) list.push(j)
		if (!add && i >= 0) list.splice(i, 1)
	}
	savePolicy(policy)
	return [...new Set(list.map(j => acc.displayName(j)))].join(', ') || '(empty)'
}

const fmtTime = (ts: number) => new Date(ts * 1000).toLocaleString()

const HELP = `
Accounts      add <name> | use <name> | accounts | logout <name> | forget <name> (after logout)
Chats         chats | show <chat> [n]          (show never sends a read receipt)
              read <chat>                       (marks read locally; sends receipt only if allowlisted)
              send <chat> <text>
Receipts      receipt-allow <chat> | receipt-deny <chat> | receipts [n]   (receipts you received)
Calls         calls [n] | call-mode everyone|allowlist | call-allow <num> | call-deny <num> | call-unknown on|off
Hold area     hold <chat> | unhold <chat> | held | release [chat|all]
Other         study on|off | policy | help | quit
<chat> = number from \`chats\`, phone number with country code, or a JID.`

async function run(line: string) {
	const [cmd, ...args] = line.trim().split(/\s+/)
	const policyChanged = () => savePolicy(policy)
	switch (cmd) {
		case '':
			return
		case 'help':
			return console.log(HELP)
		case 'add': {
			if (!args[0] || !/^[\w-]+$/.test(args[0])) throw new Error('Usage: add <name> (letters, digits, - or _)')
			const existing = accounts.get(args[0])
			if (existing && (existing.state === 'closed' || existing.state === 'logged-out')) await existing.connect() // retry linking
			current = addAccount(args[0])
			lastChatList = []
			return
		}
		case 'use':
			if (!accounts.has(args[0])) throw new Error(`No account "${args[0]}"`)
			current = accounts.get(args[0])
			lastChatList = []
			return
		case 'accounts':
			for (const a of accounts.values()) console.log(`${a === current ? '*' : ' '} ${a.id}  ${a.state}  ${a.sock?.user?.id ?? ''}`)
			return
		case 'logout': {
			const a = accounts.get(args[0])
			if (!a) throw new Error(`No account "${args[0]}"`)
			await a.logout()
			return console.log(`Unlinked ${a.id}. Its data is still in ${path.join(DATA_DIR, 'accounts', a.id)}.`)
		}
		case 'chats': {
			const acc = need()
			const rows = [...acc.messages.entries()]
				.map(([chat, msgs]) => [chat, msgs.filter(m => acc.visible(m))] as const)
				.filter(([, msgs]) => msgs.length)
				.map(([chat, msgs]) => ({ chat, last: msgs[msgs.length - 1], unread: msgs.filter(m => !m.readLocally).length }))
				.sort((a, b) => b.last.ts - a.last.ts)
			lastChatList = rows.map(r => r.chat)
			rows.forEach((r, i) =>
				console.log(`${String(i + 1).padStart(3)}. ${acc.displayName(r.chat)}${acc.phoneOf(r.chat) ? ` [${acc.phoneOf(r.chat)}]` : ''}${r.unread ? ` (${r.unread} unread)` : ''} — ${r.last.text.slice(0, 50)}`)
			)
			if (!rows.length) console.log('No messages yet this session.')
			return
		}
		case 'show': {
			const acc = need()
			const chat = resolveChat(acc, args[0])
			const n = Number(args[1] ?? 20)
			for (const m of (acc.messages.get(chat) ?? []).filter(m => acc.visible(m)).slice(-n)) {
				const who = m.fromMe ? 'me' : (m.pushName ?? m.sender.split('@')[0])
				console.log(`${m.readLocally ? ' ' : '•'} ${fmtTime(m.ts)}  ${who}: ${m.text}`)
			}
			return
		}
		case 'read': {
			const acc = need()
			const chat = resolveChat(acc, args[0])
			const r = await acc.markRead(chat)
			return console.log(`${r.local} message(s) read locally; read receipt ${r.receiptSent ? 'SENT (allowlisted)' : 'not sent'}.`)
		}
		case 'send': {
			const acc = need()
			const chat = resolveChat(acc, args[0])
			const text = line.trim().split(/\s+/).slice(2).join(' ')
			if (!text) throw new Error('Usage: send <chat> <text>')
			if (!acc.sock || acc.state !== 'open') throw new Error('Account not connected.')
			await acc.sendText(chat, text)
			return console.log(`Sent as ${acc.id} (${acc.sock.user?.id}).`)
		}
		case 'receipt-allow':
		case 'receipt-deny': {
			const acc = need()
			return console.log(`Read-receipt allowlist: ${await editList(acc, acc.policy.receiptAllowlist, args[0], cmd === 'receipt-allow')}`)
		}
		case 'receipts': {
			const acc = need()
			for (const r of acc.log.read('receipts').slice(-Number(args[0] ?? 20)))
				console.log(`${r.at}  ${r.status.padEnd(9)} ${acc.displayName(r.user ?? r.chat)}  msg ${r.messageId}`)
			return
		}
		case 'calls': {
			const acc = need()
			blockedCalls = 0
			const offers = acc.log.read('calls').filter(c => c.status === 'offer')
			for (const c of offers.slice(-Number(args[0] ?? 20)))
				console.log(`${c.date}  ${c.allowed ? 'allowed' : 'BLOCKED'}  ${c.isVideo ? 'video' : 'voice'}  ${acc.displayName(c.from)}  (${c.reason})`)
			if (!offers.length) console.log('No call attempts logged.')
			return
		}
		case 'call-mode':
			if (args[0] !== 'everyone' && args[0] !== 'allowlist' && args[0] !== 'blocklist')
				throw new Error('Usage: call-mode everyone|blocklist|allowlist')
			need().policy.calls.mode = args[0]
			policyChanged()
			return console.log(`Calls: ${args[0]}`)
		case 'call-block':
		case 'call-unblock': {
			const acc = need()
			return console.log(`Call blocklist: ${await editList(acc, acc.policy.calls.blocklist, args[0], cmd === 'call-block')}`)
		}
		case 'call-allow':
		case 'call-deny': {
			const acc = need()
			return console.log(`Call allowlist: ${await editList(acc, acc.policy.calls.allowlist, args[0], cmd === 'call-allow')}`)
		}
		case 'call-unknown':
			need().policy.calls.allowUnknown = args[0] === 'on'
			policyChanged()
			return console.log(`Unknown callers: ${args[0] === 'on' ? 'allowed' : 'blocked'} (when call-mode is allowlist)`)
		case 'hold':
		case 'unhold': {
			const acc = need()
			return console.log(`Held chats: ${await editList(acc, acc.policy.holdChats, args[0], cmd === 'hold')}`)
		}
		case 'held': {
			const acc = need()
			for (const [chat, msgs] of acc.held) console.log(`${acc.displayName(chat)}: ${msgs.length} held`)
			if (!acc.held.size) console.log('Nothing held.')
			return
		}
		case 'release': {
			const acc = need()
			const chat = !args[0] || args[0] === 'all' ? undefined : resolveChat(acc, args[0])
			const n = acc.release(chat)
			heldCount = [...accounts.values()].reduce((s, a) => s + [...a.held.values()].reduce((t, m) => t + m.length, 0), 0)
			return console.log(`Released ${n} message(s) to the inbox (not marked read).`)
		}
		case 'forget': {
			const a = accounts.get(args[0])
			const dir = path.join(DATA_DIR, 'accounts', args[0] ?? '')
			if (!args[0] || (!a && !policy.accounts[args[0]])) throw new Error(`No account "${args[0]}"`)
			if (fs.existsSync(path.join(dir, 'auth', 'creds.json')))
				throw new Error(`"${args[0]}" is linked. Use \`logout ${args[0]}\` first.`)
			checkProfile(args[0], accounts.keys())
			await a?.disconnect()
			lastChatList = []
			accounts.delete(args[0])
			delete policy.accounts[args[0]]
			savePolicy(policy)
			fs.rmSync(dir, { recursive: true, force: true })
			if (current === a) current = accounts.values().next().value
			return console.log(`Removed unlinked account "${args[0]}".`)
		}
		case 'study': {
			const acc = need()
			if (args[0] !== 'on' && args[0] !== 'off') throw new Error('Usage: study on|off')
			acc.policy.studyMode = args[0] === 'on'
			if (!acc.policy.studyMode) {
				acc.release()
				heldCount = [...accounts.values()].reduce((n, a) => n + [...a.held.values()].reduce((k, list) => k + list.length, 0), 0)
			}
			savePolicy(policy)
			return console.log(`Study mode ${args[0]} for ${acc.id}: ${acc.policy.studyMode ? 'call and hold rules apply' : 'all calls ring, nothing held'}.`)
		}
		case 'policy':
			return console.log(JSON.stringify({ ...policyFor(need().id), picture: undefined }, null, 2))
		case 'quit':
		case 'exit':
			for (const a of accounts.values()) await a.disconnect()
			process.exit(0)
		default:
			throw new Error(`Unknown command "${cmd}". Type help.`)
	}
}

console.log('WhatsApp X. Type `help`.')
console.log('⚠ Unofficial client: test with a spare number first. Your phone still sends its own receipts and rings for calls.')

// Reconnect previously linked accounts.
const accDir = path.join(DATA_DIR, 'accounts')
if (fs.existsSync(accDir)) {
	for (const id of fs.readdirSync(accDir)) {
		if (fs.existsSync(path.join(accDir, id, 'auth', 'creds.json')) && policyFor(id).keepOnline) addAccount(id)
	}
}

prompt()
rl.on('line', async line => {
	try {
		await run(line)
	} catch (e) {
		console.log(`Error: ${(e as Error).message}`)
	}
	prompt()
})
