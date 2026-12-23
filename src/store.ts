import fs from 'node:fs'
import path from 'node:path'

export type LogStream =
	| 'messages'
	| 'edits'
	| 'media-updates'
	| 'hidden-local'
	| 'held'
	| 'calls'
	| 'receipts'
	| 'sent-receipts'
	| 'self-reads'
	| 'local-reads'
	| 'released'
	| 'deletes'
	| 'expired'
	| 'revoked'
	| 'reactions'
	| 'media-evicted'

/** Atomically write JSON via a temporary file + rename so crashes never corrupt state. */
export function writeJsonAtomic(filePath: string, data: unknown) {
	fs.mkdirSync(path.dirname(filePath), { recursive: true })
	const tmp = `${filePath}.${process.pid}.tmp`
	fs.writeFileSync(tmp, JSON.stringify(data))
	fs.renameSync(tmp, filePath)
}

/** Resilient append-only JSONL logs per account. */
export class EventLog {
	constructor(private dir: string) {
		fs.mkdirSync(dir, { recursive: true })
	}

	append(stream: LogStream, entry: object) {
		const line = JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n'
		fs.appendFileSync(path.join(this.dir, `${stream}.jsonl`), line)
	}

	read<T = any>(stream: LogStream | string): T[] {
		const file = path.join(this.dir, `${stream}.jsonl`)
		if (!fs.existsSync(file)) return []
		const out: T[] = []
		const lines = fs.readFileSync(file, 'utf8').split('\n')
		for (const line of lines) {
			if (!line.trim()) continue
			try {
				out.push(JSON.parse(line) as T)
			} catch {
				// Skip any partial/corrupted line from an abrupt crash instead of breaking boot.
			}
		}
		return out
	}
}
