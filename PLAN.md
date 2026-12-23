# Development history

The stage notes below describe earlier designs. For the current architecture see [the build entry points](scripts/build.mjs), [Electron shell](src/app/main.ts), [shared UI](src/web/app.ts) and [local HTTP server](src/server/http.ts). The Windows installer is built with `npm run dist:win`. The client stores append-only chat logs and per-message temporary files.

# Study-mode WhatsApp client: cross-check and staged plan

Checked against the installed `baileys@7.2.3` source (`node_modules/baileys/lib`), 2026-12-15.

## Read this first: two risks the original plan understated

1. **Account ban risk.** Baileys is an unofficial reimplementation of WhatsApp's protocol. Using it breaks WhatsApp's Terms of Service, and accounts using unofficial clients can be restricted or banned. For a six-month study period, test with a **spare number first**, never send bulk or automated messages, and keep your phone as the primary device.
2. **Your phone is also a device.** Ticks, "Ringing" and delivery are reported by *any* of your devices. While your phone is online, it delivers messages (two grey ticks) and rings for calls itself, whatever this desktop client does. Features 2b and 3b below only have a chance when the phone is offline. Linked devices are also logged out if the phone stays offline for about 14 days.

## Cross-check, feature by feature

| # | Claim in the proposal | What the source shows | Verdict |
|---|---|---|---|
| 1 | Read receipts are a separate, explicit operation | `readMessages()` → `sendReceipts(keys,'read'/'read-self')` in `Socket/messages-send.js`. No internal code path sends `read`, `read-self` or `played` on its own; the receive path only sends delivery/`inactive`/`sender`/`peer_msg`/`hist_sync` receipts. | **Correct.** Gating our own calls (plus wrapping `sock.readMessages`/`sock.sendReceipts`) is enough. Reading on the phone still sends receipts. |
| 2a | Call events with caller, time, call ID | `ev.emit('call', [{ id, from, callerPn, date, isVideo, isGroup, status, offline }])` in `handleCall`. | **Correct.** |
| 2a | Voice/video calls work in the client | Core Baileys cannot answer or carry audio/video; it has a hook "for calling plugins such as `baileys-voip`". `rejectCall()` sends an explicit decline. | **Partly.** Plan on answering allowed calls on the phone. A voice plugin is an optional later experiment. |
| 2b | Keep caller on "Calling…" | Baileys acks the call stanza automatically (`sendMessageAck` in `handleCall`'s `finally`). Your phone also receives the offer and rings. | **Not achievable while the phone is online.** Do not build the product around it. |
| 3a | Hidden holding area for selected chats | Pure app logic. | **Correct and dependable.** |
| 3b | Keep sender on one tick | A delivery receipt is sent automatically inside `handleMessage` before the app sees the message. The only built-in hook, `config.shouldIgnoreJid`, answers with a **NACK** and drops the message without decrypting it on this device. | **Experimental and risky**: possible lost or re-sent messages, and useless while the phone is online. Deferred to Stage 4, off by default. |
| 4 | Multiple accounts, separate auth/state | One `makeWASocket` per account with its own `useMultiFileAuthState` folder works. The file helper is a demo, not production storage. | **Correct.** Encrypt auth at rest in Stage 3 (Electron `safeStorage` = Windows DPAPI). |
| 5 | Selective outgoing receipts; still see others' | Same gate as #1. `readMessages` picks `read` vs `read-self` from your privacy setting, so keep "Read receipts" **on** in WhatsApp and let the gate decide. Incoming: `messages.update` (status 4 = read, 5 = played) and `message-receipt.update` for groups. | **Plausible hypothesis, needs testing** with a second account. |

Also confirmed: `markOnlineOnConnect` defaults to `true`; we set it `false` so connecting doesn't show you as "online".

## Stages

### Stage 1: headless feasibility prototype (built now)
Node + TypeScript command-line app in `src/`. No UI. Goal: prove the behaviours with test accounts.
- Multiple accounts, each linked by QR, separate auth folders under `data/accounts/<id>/`.
- **Receipt gate**: only allowlisted contacts get read receipts; everything else is "read locally".
- **Call policy**: everyone / allowlist / unknown-caller toggle; blocked calls are logged silently as attempts (not rejected, because rejecting tells the caller).
- **Hold area**: messages from held chats go to a holding log and stay hidden until released.
- **Receipt log**: records the read/delivered receipts WhatsApp actually sends you.
- Everything logged to JSONL so test results can be compared.

**Exit criteria (test with a spare number + a friend's or second phone):**
1. Read a group message via `read`; the other member's *Message info* shows no read by you.
2. Read a 1:1 message from a non-allowlisted contact; they still see two grey ticks.
3. Allowlisted contact gets blue ticks.
4. With WhatsApp "Read receipts" on, you still see blue ticks from others (check `receipts` output).
5. Blocked call appears in `calls` with no popup; allowed call is announced.
6. Repeat 1–5 with phone online, phone in airplane mode, and after restarting the client.

### Stage 2: Electron desktop app
- Electron + TypeScript, Baileys runs in the main process (or a utility process per account), UI in the renderer over a narrow IPC API.
- Chat list, conversation view, compose box with clear "sending as <account>" label, account switcher sidebar.
- Opening a chat marks it read **locally**; receipts only go through the Stage 1 gate.
- Windows notifications per account; held chats and blocked calls never notify.
- "Study mode" toggle that switches hold/call rules together, with an end-of-session summary.

### Stage 3: hardening
- SQLite (`better-sqlite3`) for messages, receipts and attempts instead of JSONL.
- Auth state stored in SQLite, encrypted with Electron `safeStorage`; write-through on every `creds.update`/key update.
- Reconnect/backoff, logged-out detection per account, Baileys version pinning and an update checklist.
- Packaging with an installer; auto-start minimized to tray.

### Stage 4: protocol experiments (optional, off by default)
- 3b: per-chat `shouldIgnoreJid` NACK experiment with the phone **offline**, measuring re-delivery and loss.
- 2b: observe the caller's screen with the phone offline and the client not acking the offer.
- Voice calls via a calling plugin, if one proves compatible.
Only promote an experiment to a feature if it passes repeated tests without lost messages.

## Running Stage 1

```powershell
npm install
npm start
```
Then `add test1`, scan the QR from the phone (WhatsApp > Linked devices > Link a device), and work through the exit criteria above. Logs for each account are in `data/accounts/<name>/logs/*.jsonl`; `data/` holds login keys, so never share or commit it.

## Stage 1 results (2026-12-16)
Checks 1–5 passed with a second phone, after the fixes below. Logs agree: one allowlisted receipt sent, one allowed call, blocked calls logged silently, incoming read receipts recorded.

Fixes made during testing: clearer errors for placeholder input; allowlists store both phone-number and LID forms; `chats` shows phone numbers; own-device reads are warned about instead of logged as incoming receipts; protocol messages hidden; QR loop stops for never-linked accounts; unlinked accounts clear their keys so `add <name>` re-links.

Observed: WhatsApp removed linked devices (`device_removed`) during testing. Keep watching for unexplained unlinks before relying on the main number.

## Stage 2: desktop app (built 2026-12-16)
Run it (close the command-line client first; only one may use `data/` at a time):
```powershell
npm run app
```
- `src/app/main.ts`: Electron main process; runs the same `Account` engine as Stage 1, Windows notifications, IPC.
- `src/app/preload.ts`: narrow `window.api` bridge (context isolation + sandbox on).
- `src/app/renderer/`: UI. Message text is only ever inserted as text, never HTML.
- Engine additions: chat history and local read state survive restarts; per-account study mode (off = all calls ring, nothing held; receipt rules always apply); held/released state persisted.
- Study mode off shows a session summary and releases held messages.
- Not yet: tray icon, encrypted login storage, SQLite, installer (Stage 3).
