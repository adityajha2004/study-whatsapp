# WhatsApp X

A WhatsApp app for Windows that helps you stay focused. Choose who can alert you, who sees your blue ticks, and which chats stay quiet while you study.

> **Please read first:** This is not an official WhatsApp app and is not connected to WhatsApp or Meta. [WhatsApp may restrict or ban accounts that use unofficial apps](https://faq.whatsapp.com/378279804439436/). Try it with a spare number first.

## Get started

1. Follow the [Windows guide](INSTALL-WINDOWS.md) to install the app.
2. Click **Link WhatsApp Account** and give it a name.
3. On your phone, open WhatsApp → **Linked devices** → **Link a device**, and scan the QR code.

You will see your contacts, groups and messages from about the last hour. New messages appear as they arrive.

## What you can do

- **Study Mode:** keep chosen chats and calls quiet. When you turn it off, you see what you missed.
- **Blue ticks:** choose who can see that you read their messages.
- **Account pictures:** using more than one account? Give each its own picture in **Rules & Settings**, so you can tell them apart when switching.
- **Alerts:** off for every chat at first. Turn them on for the chats you care about.
- **Timer:** make new messages in a chat disappear after the time you set. Messages you receive start counting when you read them, so they cannot vanish before you see them.
- **View once (①):** send a photo, video or voice note that can be opened once. Text is sent as a picture.
- **Reply, forward, delete:** point at a message and click **•••**.
- **Hide promotions:** hides messages that look like ads. It can make mistakes, so click **🏷️** above your chats to see what was hidden.

**Good to know:** Timers and Delete ask WhatsApp to remove a message. If you are offline when a timer ends, the app asks as soon as it reconnects. This can still fail, and the other person may already have saved the message. Files can be up to 25 MB.

## WhatsApp X or the official app?

| | WhatsApp X | Official WhatsApp |
| --- | --- | --- |
| Study Mode | Yes, with a summary at the end | No |
| Quiet chats | Messages wait in a separate place until you want them | You can mute or archive chats |
| Blue ticks | Choose person by person | One setting for most chats |
| Call alerts | Choose who can alert you | Standard call settings |
| Answering calls | No, use your phone | Yes, on your PC |
| Deleted messages | May keep a copy on your PC | Removed |
| View-once photos | May keep a copy on your PC | Disappear after opening |
| Older chats | About the last hour | Much more history |
| Status and screen sharing | No | Yes |
| Risk to your account | Could be restricted or banned | This is the app WhatsApp supports |
| Updates | You download them yourself | From WhatsApp or the Microsoft Store |

**Choose WhatsApp X** for fewer distractions and more control. **Choose the official app** for calls, Status, full history and the safest option.

Blue-tick choices only affect this app. Reading a chat on your phone can still send a blue tick.

## Your privacy

Your messages, files and login details are saved on your PC. Never share the app's `data` folder or your QR code. Please respect people who delete a message or send it as view once.

## For developers

You need Node.js 20 or newer.

```powershell
npm install
npm run app     # desktop app
npm run web     # in your browser
npm start       # command line
```

To build the Windows installer (saved in `release/`):

```powershell
npm.cmd ci
npm.cmd run typecheck
npm.cmd run verify
npm.cmd run dist:win
```

From source, your data is saved in `data/`. The installed app uses `%APPDATA%\WhatsApp X\data`, or your older `Study WhatsApp` or `study-whatsapp` folder if you upgraded. Only run one copy of the app at a time.
