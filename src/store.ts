import fs from 'node:fs'
import path from 'node:path'

/** Append-only JSONL logs per account. Stage 3 replaces this with SQLite. */
export class EventLog {
	constructor(private dir: string) {
		fs.mkdirSync(dir, { recursive: true })
	}

	append(
		stream: 'messages' | 'held' | 'calls' | 'receipts' | 'sent-receipts' | 'self-reads' | 'local-reads' | 'released',
		entry: object
	) {
		const line = JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n'
		fs.appendFileSync(path.join(this.dir, `${stream}.jsonl`), line)
	}

	read<T = any>(stream: string): T[] {
		const file = path.join(this.dir, `${stream}.jsonl`)
		if (!fs.existsSync(file)) return []
		return fs
			.readFileSync(file, 'utf8')
			.split('\n')
			.filter(Boolean)
			.map(l => JSON.parse(l) as T)
	}
}
