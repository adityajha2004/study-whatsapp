# Study WhatsApp

A personal WhatsApp client for distraction-free study sessions—with **Browser** and **Electron Desktop** support, redesigned in sync with official WhatsApp Web and powered by TypeScript and [Baileys](https://github.com/WhiskeySockets/Baileys).

> ⚠ **Unofficial client.** Baileys reimplements WhatsApp's protocol and is not affiliated with WhatsApp or Meta. Using it may break WhatsApp's Terms of Service and can get an account restricted or banned. Always test with a spare number first.

## Try it on Windows without Git or Node.js

1. Open this repository's [Releases page](https://github.com/adityajha2004/study-whatsapp/releases/latest).
2. Under **Assets**, download `Study-WhatsApp-Setup-2.0.1-x64.exe`.
3. Run the installer, then open **Study WhatsApp** from the Start menu or desktop shortcut.
4. In the app, select **Link WhatsApp Account**, give the account a name, and select **Generate QR**. Scan that QR code from WhatsApp on your own phone under **Linked devices → Link a device**.

The installer contains the app; testers do not need a GitHub account, Git, Node.js, or a terminal. See the [complete Windows setup guide](INSTALL-WINDOWS.md) for screenshots-free, step-by-step instructions, troubleshooting, updates, and data removal.

## Features
- **Browser & Desktop Support:** Run in Chrome/Edge/Firefox (`npm run web`) or as an Electron desktop app (`npm run app`), backed by a unified local `127.0.0.1` server with session-token auth.
- **WhatsApp Web–Inspired UI:** Dark and light themes, instant client-side search, filter pills (`All`, `Unread`, `Contacts`, `Groups`), persistent compose bar with draft memory, and quick emoji picker.
- **Multi-Account QR Linking:** Add multiple WhatsApp accounts via QR code with connection staggering and safe reconnect lifecycle.
- **Contact & Group Sync (without full history bloat):** Automatically syncs contacts with chat history and participating groups without forcing full chat-history imports (configurable in Rules).
- **Receiver Media & Reactions:** Downloads and renders incoming images (with lightbox), videos, voice/audio notes, WebP stickers, documents, and emoji reactions.
- **Anti-Delete & One-Time (View-Once) Preservation:** Preserves deleted messages and one-time media locally, clearly labeled `[This message was deleted]` and `[This message was one-time]`.
- **Selective Read Receipts:** Opening a chat marks it read locally; blue ticks are sent only to allowlisted contacts/groups.
- **Study Mode & Call Blocklist/Allowlist:** Block noisy callers silently (logged, never rejected) while alerting for non-blocked callers so you can answer on your phone or official WhatsApp Desktop.

## Run
Requires Node.js 20+.

```powershell
npm install
npm run web     # browser mode (opens http://127.0.0.1:3456/?token=...)
npm run app     # Electron desktop app
npm start       # command-line client (Stage 1)
```

When running from source, login keys, logs, and cached media are stored locally in `data/` (git-ignored). The installed Windows app stores them in `%APPDATA%\Study WhatsApp\data`. Never share either folder.

## Build the Windows installer

On a Windows x64 machine with Node.js 20+:

```powershell
npm.cmd ci
npm.cmd run typecheck
npm.cmd run verify
npm.cmd run dist:win
```

The installer is created in `release/`. That folder is ignored by Git. The `.exe` is published as a [GitHub Release asset](https://github.com/adityajha2004/study-whatsapp/releases), because it is larger than GitHub's 100 MiB limit for normal Git files.
