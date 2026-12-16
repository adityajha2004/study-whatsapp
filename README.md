# Study WhatsApp

A personal WhatsApp client for distraction-free study sessions—with **Browser** and **Electron Desktop** support, redesigned in sync with official WhatsApp Web and powered by TypeScript and [Baileys](https://github.com/WhiskeySockets/Baileys).

> ⚠ **Unofficial client.** Baileys reimplements WhatsApp's protocol and is not affiliated with WhatsApp or Meta. Using it may break WhatsApp's Terms of Service and can get an account restricted or banned. Always test with a spare number first.

## Try it on Windows without Git or Node.js

1. Open this repository's [Releases page](https://github.com/adityajha2004/study-whatsapp/releases/latest).
2. Under **Assets**, download `Study-WhatsApp-Setup-2.0.2-x64.exe`.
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

## How does it compare with official WhatsApp Desktop?

Both apps link to your own WhatsApp account. **Study WhatsApp is an unofficial app**, so consider the benefits and limits before linking a number you rely on.

### What Study WhatsApp offers

This table covers the features in the current app. Some are special to Study WhatsApp; others are also in the official app.

| What matters | Study WhatsApp | Official WhatsApp Desktop |
| --- | --- | --- |
| Study Mode | Turn it on to apply your call and held-chat rules. Turn it off to let all calls alert and release held messages. | You can mute or archive chats, but there is no matching Study Mode. |
| Held chats | Choose chats to keep quiet. Their incoming messages go to **Held Messages**; release one chat or all chats when ready. | Muted or archived messages still arrive in your normal chats. |
| Study session summary | When you turn Study Mode off, see how long you studied, how many call alerts were silenced, and how many messages were released. | No matching study-session summary. |
| Call alert rules | Choose **Everyone**, a blocklist, or an allowlist. In allowlist mode, you can also choose whether unknown callers alert you. Silenced calls are logged, not rejected. | Has call alerts and standard call controls, but not these study-specific lists. You can answer calls on your PC. |
| Call log | See allowed and silenced voice or video call attempts, with the caller, time, and reason. Allowed calls show an on-screen alert. | Has call history and lets you make and answer calls. |
| Blue ticks | Choose which contacts and groups this app sends read receipts to. Opening other chats marks them read only inside this app. | The usual read-receipts setting is on or off for most chats. |
| Receipt log | See a list of delivery and read receipts received from other people. Sent messages also show tick status in their chats. | Shows message ticks and message info. |
| Deleted and view-once content | Can keep local copies of some incoming deleted messages and view-once media received while connected, with clear labels. | Deleted messages are replaced with a deletion notice, and view-once media disappears after it is opened. |
| More than one account | Link several numbers by QR code, switch between them in one window, and keep each account's chats, rules, and unread count separate. Saved accounts reconnect when the app starts. | WhatsApp's built-in multiple-account feature is for phones. |
| Contacts and groups | Sync contacts and groups automatically, or press **Sync** to refresh either list. | Also shows your WhatsApp contacts, groups, and chats. |
| Old chat history | Start with contacts and groups only, or choose to import old messages when linking. New messages are saved locally. | Shows the chat history WhatsApp makes available to linked devices. |
| Finding chats | Search chat, contact, and group names or phone numbers. Use **All**, **Unread**, **Contacts**, and **Groups** views, or type a full number to start a chat. | Also has search and chat filters; its search can find message text too. |
| Text and replies | Send text, reply to a specific message, open links, and see sent, delivered, and read ticks. | Also supports messages, replies, links, and ticks. |
| Sending files | Send images, videos, audio, and documents up to **25 MB**. Choose a file, paste one, or drag it into a chat; add a caption where supported. | Also sends files and media, with its own limits and options. |
| Receiving files | View images, videos, voice notes, audio, stickers, and documents. Open images larger and download images or documents. | Also receives and displays these common media types. |
| Reactions | Shows emoji reactions on received messages. | Can both show and add emoji reactions. |
| Writing and appearance | Keeps a draft for each chat while the app is open, offers quick emoji buttons, and has light and dark themes. | Also has drafts, emoji tools, and light and dark themes. |
| Notifications | The installed app can show Windows notifications for new messages and allowed calls; held chats and silenced calls stay quiet in this app. | Also shows desktop notifications and can handle calls directly. |
| Where it runs | Use the Windows installer, or run the source version in a browser or Electron window. | Has an official Windows app and a separate WhatsApp Web site. |
| Account and local data controls | Refresh a QR code, relink or unlink an account, and remove its saved local data. Messages and media stay on your PC, with a size limit for cached media. | Also lets you link or unlink a device; its data handling and account controls differ. |

### Where the official app is better

| What matters | Study WhatsApp | Official WhatsApp Desktop |
| --- | --- | --- |
| Account safety and support | Uses an unofficial connection method. WhatsApp does not support it, and using it may lead to account restrictions or a ban. | Made and supported by WhatsApp. |
| Voice and video calls | Can alert you about calls, but you must answer on your phone or the official app. Silencing an alert here does not stop the call on your other devices. | Lets you make and answer voice and video calls on your PC, including screen sharing. |
| Full set of features | Focuses on chats and study controls; it does not include features such as Status updates or screen sharing. | Includes chats, calls, Status, screen sharing, and more. |
| Message privacy on your PC | Saves login keys, messages, and media locally. Keeping deleted or view-once content can go against what the sender expected, so protect your Windows account and data folder. | Follows WhatsApp's normal delete and view-once behavior. |
| Updates and installer trust | You download updates from this GitHub repository yourself. The current Windows installer is not code signed. | Distributed and updated through official WhatsApp channels, including the Microsoft Store on Windows. |
| Older chats | By default, it syncs contacts and groups without importing old messages; you can turn history import on before linking. | Provides the usual synced chat history on desktop. |

**A note about blue ticks:** This app's rule controls what *this app* sends. Your phone and other linked devices may behave differently. For official-app details, see WhatsApp's pages about [Windows Desktop](https://www.whatsapp.com/download/windows), [multiple accounts](https://faq.whatsapp.com/1068436057886812/), [search](https://faq.whatsapp.com/1131773267485499/), [read receipts](https://faq.whatsapp.com/665923838265756/), [deleted messages](https://faq.whatsapp.com/1370476507114859/), [view-once media](https://faq.whatsapp.com/578442220724722/), and [the risks of unofficial linked apps](https://faq.whatsapp.com/378279804439436/).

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
