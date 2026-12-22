import fs from 'node:fs'
import path from 'node:path'
import { app } from 'electron'

app.setName('WhatsApp X')

// Only the installed app moves its data to the user profile (it may run from a read-only folder).
// `npm run app` from source keeps using the project's data/ folder, like the web server and CLI.
// Set this before importing main.ts, which loads the shared data policy.
if (app.isPackaged) {
	// Keep existing device keys in place when upgrading under the new name.
	const appData = app.getPath('appData')
	const userData = ['Study WhatsApp', 'study-whatsapp', 'WhatsApp X']
		.map(name => path.join(appData, name))
		.find(dir => fs.existsSync(path.join(dir, 'data'))) ?? path.join(appData, 'WhatsApp X')
	app.setPath('userData', userData)
	process.env.STUDY_WA_DATA ??= path.join(userData, 'data')
}

await import('./main.js')
