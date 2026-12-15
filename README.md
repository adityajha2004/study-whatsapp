# Study WhatsApp

A personal desktop WhatsApp client for distraction-free study sessions, built with Electron, TypeScript and [Baileys](https://github.com/WhiskeySockets/Baileys).

> ⚠ **Unofficial client.** Baileys reimplements WhatsApp's protocol and is not affiliated with WhatsApp or Meta. Using it may break WhatsApp's Terms of Service and can get an account restricted or banned. Test with a spare number.

## Features
- **Read receipts only for people you choose.** Opening a chat marks it read on this computer; blue ticks are sent only to allowlisted contacts and groups.
- **Study mode** per account: calls from people not on your allowlist are logged silently (not rejected), and chats you choose are held quietly until you end the session.
- **Multiple accounts**, each linked by QR code with its own rules.
- **Contacts** synced from your phone's saved names; receipts you receive are logged.

Your phone still receives everything and sends its own receipts if you open chats on it. See [PLAN.md](PLAN.md) for what was verified and the limits.

## Run
Requires Node.js 20+ on Windows.
```powershell
npm install
npm run app     # desktop app
npm start       # command-line client (Stage 1)
```
Login keys and message history are stored in `data/` (git-ignored). Never share that folder.
