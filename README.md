# WhatsApp X

An unofficial WhatsApp client for Windows and browsers, built with TypeScript, Electron and [Baileys](https://github.com/WhiskeySockets/Baileys). The interface uses an AMOLED black theme.

**Account risk** — [WhatsApp warns that unofficial linked clients can lead to temporary or permanent bans](https://faq.whatsapp.com/378279804439436/). Use a spare number for testing. Keep login keys, messages, cached media and QR codes private.

## Getting started

See the [Windows guide](INSTALL-WINDOWS.md) or run the source below. Link your phone by QR. Each account has its own data and settings. Only run one client against a data folder at a time.

Linking imports contacts, groups and messages WhatsApp supplies from the preceding hour. Older local messages stay in place. New messages continue normally. Use **Sync** under Contacts or Groups to refresh the directory.

## Chat controls

- **Alerts** starts off for each chat. Turn it on to receive desktop notifications while the app is open. Browser mode requires permission. Held chats and the focused conversation stay quiet. Call rules are separate.
- **Timer** accepts minutes, including `0.5` for 30 seconds. Changing or disabling it affects future messages. Each earlier message keeps its deadline. Received messages expire locally. For messages sent here the app also requests deletion if online at expiry. A closed app clears overdue local content on restart. Remote removal can fail, and recipients can keep copies. This timer does not change the [official WhatsApp chat setting](https://about.fb.com/news/2021/12/whatsapp-default-disappearing-messages-multiple-durations/).
- **①** selects a send mode for the next message. [WhatsApp View Once](https://about.fb.com/news/2023/12/whatsapp-view-once-voice-messages/) works with photos, videos and voice notes. Here, use Ogg for voice notes. Text is rendered as a PNG locally. For other files in a direct chat, **Delete after read receipt** sends a regular file, then requests deletion on a read receipt. The recipient can save it. If receipts are disabled it may remain indefinitely.
- Hover over a message and choose **•••** to reply or forward one copy to a contact, group or phone number. Forwarding uses available text, cached media, contact cards and static locations. Forwarded media is a regular copy. **Delete** on your own messages requests deletion for everyone. Local logs and cached files can retain copies.
- Received **Deleted** and **View once** labels describe local copies. The app can show only content actually delivered to it. Missing originals and thumbnail-only images are labeled. Saving these messages can conflict with sender expectations.
- **Rules & Settings → Hide promotions** filters Jio, Lenskart and likely business offers locally. The filter can make mistakes. Turn it off to see hidden messages. It does not block senders or erase messages.

Study Mode still supports held chats, call rules, a session summary and per-chat blue ticks. File transfers are limited to 25 MB. Calls must be answered on a phone or supported WhatsApp client.

## Run
Requires Node.js 20+.

```powershell
npm install
npm run web     # browser mode (opens http://127.0.0.1:3456/?token=...)
npm run app     # Electron desktop app
npm start       # command-line client (Stage 1)
```

When running from source, login keys, logs, and cached media are stored locally in `data/` (git-ignored). New installations use `%APPDATA%\WhatsApp X\data`. Upgrades reuse existing `Study WhatsApp` or `study-whatsapp` profile folders. Never share either folder.

## Build the Windows installer

On a Windows x64 machine with Node.js 20+:

```powershell
npm.cmd ci
npm.cmd run typecheck
npm.cmd run verify
npm.cmd run dist:win
```

The installer is created in `release/`. Keep generated files and private account data out of Git.
