# WhatsApp X

A WhatsApp app for Windows that helps you stay focused. Choose who can alert you, who sees your blue ticks, and which chats stay quiet while you study.

> **Please read first:** This is not an official WhatsApp app and is not connected to WhatsApp or Meta. [WhatsApp may restrict or ban accounts that use unofficial apps](https://faq.whatsapp.com/378279804439436/). Try it with a spare number first.

## Get started

1. Follow the [Windows guide](INSTALL-WINDOWS.md) to install the app.
2. Click **Link WhatsApp Account** and give it a name.
3. On your phone, open WhatsApp → **Linked devices** → **Link a device**, and scan the QR code.

The app imports the last hour of available history, then listens for new messages. Use **Load older messages** above a busy chat. Each account uses its own address book. If WhatsApp sends a masked number, the app prefers an available saved or profile name. Select **Contacts → Sync** to request updated data. A missing saved name can only be restored if the linked account supplies it.

## What you can do

- **Study Mode:** keep chosen chats and calls quiet. When you turn it off, you see what you missed.
- **Share reads** controls outgoing read receipts from this device. It starts off. Turn it on for a chat to share future reads when account privacy allows. Another device can still send receipts. Your own messages show one tick when sent, two when delivered and two blue ticks when a read receipt arrives. Neither side can force a missing receipt. [WhatsApp explains read receipts](https://faq.whatsapp.com/665923838265756/).
- **Group message info** is under **•••** on your own group messages. It shows current members in two lists, **Read** and **No read receipt**. Someone in the second list might have read the message without a receipt reaching this client.
- **Account pictures:** using more than one account? Give each its own picture in **Rules & Settings**, so you can tell them apart when switching.
- **Alerts** start off. Enable them in each chat. Keep the app running or minimized. The focused chat stays quiet when you are at the bottom. Use **Rules & Settings → Test notification** to test Windows or browser permission and check Do not disturb.
- **Timer** accepts minutes, including 0.5 for 30 seconds. New messages count from their send time, including held and unread messages. Turning it off keeps earlier deadlines. This app asks for remote deletion only for messages sent here.
- **View once (①)** uses native media for supported photos, videos and Ogg voice notes. A restricted incoming message may direct you to open it on your phone. If WhatsApp sends no event, this device cannot display it.
- **Five-second text** in direct chats sends ordinary text. The app requests deletion five seconds after receiving a read receipt. No receipt means no read-triggered deletion. The recipient may retain the text. A shorter chat timer still applies.
- **Edit** changes your own text during [WhatsApp’s edit window](https://blog.whatsapp.com/now-you-can-edit-your-whatsapp-messages/). Recipients see the Edited label. **Send correction** posts a separate reply afterward.
- **Delete** requests removal of your own message. There is no local age restriction on that button. [WhatsApp controls remote deletion](https://faq.whatsapp.com/1370476507114859/). **Hide on this device** hides any message locally and leaves its stored record intact.
- **Forward** sends a regular copy to one recipient. Unsupported message types and incomplete files have no Forward action.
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

Your messages, files and login details are saved on your PC. The default media cache is 500 MB per account. Received deleted and View Once files are removed last under storage pressure. This limit covers media only. The chat logs can grow beyond it. Timed messages migrate from a single snapshot to individual files on first launch. Back up your private data securely with the app closed before upgrading. An unlinked legacy profile without a recorded identity needs a new label to link safely. Never share the app's `data` folder or your QR code. Please respect people who delete a message or send it as view once.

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
