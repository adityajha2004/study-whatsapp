import fs from 'node:fs'
import path from 'node:path'
import { app } from 'electron'

app.setName('Study WhatsApp')

// Only the installed app moves its data to the user profile (it may run from a read-only folder).
// `npm run app` from source keeps using the project's data/ folder, like the web server and CLI.
// Set this before importing main.ts, which loads the shared data policy.
if (app.isPackaged) {
	// Electron can derive userData from package.json's name ("study-whatsapp") before this code runs,
	// so setName() alone may not move it. Pin the folder the setup guide names, but keep using the old
	// one if an earlier install already stored accounts there.
	const appData = app.getPath('appData')
	const documented = path.join(appData, 'Study WhatsApp')
	const legacyData = path.join(appData, 'study-whatsapp', 'data')
	const useLegacy = !fs.existsSync(path.join(documented, 'data')) && fs.existsSync(legacyData)
	const userData = useLegacy ? path.join(appData, 'study-whatsapp') : documented
	app.setPath('userData', userData)
	process.env.STUDY_WA_DATA ??= path.join(userData, 'data')
}

await import('./main.js')
