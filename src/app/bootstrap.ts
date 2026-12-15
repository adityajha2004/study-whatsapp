import path from 'node:path'
import { app } from 'electron'

// The packaged app can start from a read-only installation directory.
// Set this before importing main.ts, which loads the shared data policy.
app.setName('Study WhatsApp')
process.env.STUDY_WA_DATA ??= path.join(app.getPath('userData'), 'data')

await import('./main.js')
