# Install and try WhatsApp X on Windows

This guide is for someone who has never used Git or a command line. You need a Windows 10 or 11 PC with a 64-bit Intel or AMD processor, internet access, and your own phone with WhatsApp installed. Use a spare WhatsApp number for your first test. This is an **unofficial** client: WhatsApp says linking through unofficial apps can put an account at risk of restrictions or a ban. It is not made or endorsed by WhatsApp or Meta.

## Install the Windows app

1. Close any running copy before installing. The installer is unsigned. Only run a build you trust.
2. Open the [latest release](https://github.com/adityajha2004/study-whatsapp/releases/latest). Under **Assets**, download the file ending in **-x64.exe** and open it.
   - `WhatsApp-X-Setup-…` is the current app.
   - `Study-WhatsApp-Setup-…` is the older version, with the old name and without some features in the README. If that is the only file there and you want the newest features, use [Option B](#option-b-run-the-source-zip-no-git-but-requires-nodejs) instead.
3. Follow the wizard and open the app. If your linked account is already present, skip the QR steps.

### Link your own WhatsApp account

1. In the app, click **Link WhatsApp Account**.
2. Type a short label for this account, such as `Personal` or `Test`. It is just a local name in this app; it is not your phone number.
3. Click **Generate QR**. Wait a few seconds for the QR code to appear. If it expires, click **Refresh QR**.
4. On your **Android** phone, open WhatsApp, tap the **three dots** menu, then **Linked devices → Link a device**. On **iPhone**, open WhatsApp **Settings → Linked Devices → Link a Device**. Complete any phone unlock or biometric prompt.
5. Point your phone's scanner at the QR code on the PC. Wait for the app to connect and show your chats. Initial contact and group sync can take a little time.
6. To link another number, use the account selector in the app and add another account. Each number must be scanned from that number's own phone.

Your own account is required; no WhatsApp login is included in the download. This client is a linked device, so your phone remains the primary device. If WhatsApp asks you to link again later, use **Link QR** in the app and scan a new code.

### Everyday use

- The app runs locally on your PC and connects to WhatsApp through Baileys. Keep the app open to receive updates.
- Use the **Rules & Settings** button (gear icon) to change Study Mode, call alerts, read receipts, and promotion filtering. **Alerts** and **Timer** are in the chat header. Read [what each control does](README.md#what-you-can-do) before using timers or View Once.
- Use **Rules & Settings → Test notification**. If Windows stays silent, open **Settings → System → Notifications**, check both the main switch and WhatsApp X banners, and check Do not disturb. Keep the app running or minimized.
- Calls are alerted or silenced here; answer an allowed call on your phone or official WhatsApp Desktop.
- Files, messages, and login keys are saved on **your PC** in `%APPDATA%\WhatsApp X\data`. Upgrades reuse existing `%APPDATA%\Study WhatsApp\data` or `%APPDATA%\study-whatsapp\data` folders. Treat these folders as private. Do not upload it, include it in a ZIP, or send it to another tester.

### Update, unlink, or remove

- **Update:** Close WhatsApp X and securely back up its private data folder first. Download the newer installer from the Releases page and run it. Your local account data is kept in your Windows profile.
- **Unlink an account:** In the app's **Rules & Settings**, select **Unlink** for that account. If the account is not connected, choose **Remove** instead, which also deletes its saved messages from this PC. You can also remove this PC from **Linked devices** in WhatsApp on your phone.
- **Uninstall the app:** Open **Windows Settings → Apps → Installed apps**, find **WhatsApp X**, and choose **Uninstall**. Uninstalling does not necessarily erase your private account data. To remove it too, first unlink the device from WhatsApp on your phone, close the app, then press **Win + R**, open the profile folder listed above, verify it belongs to this app and delete it. This permanently deletes its local messages, media, and login keys.

### If something does not work

| What you see | What to try |
| --- | --- |
| No QR code | Check internet access, wait a few seconds, then click **Refresh QR**. |
| QR code expired | Click **Refresh QR** and scan the new code. |
| Connected but chats look sparse | New links import only the last hour of history supplied by WhatsApp. Click **🏷️** above your chats to see messages hidden as promotions. |
| App says another copy is running | Close the other WhatsApp X window. If needed, restart Windows and open one copy. |
| Windows blocked the installer | Confirm you downloaded the release asset from this repository. The release is unsigned, so Windows may display an unknown-publisher warning. |
| App still will not start | Open a [GitHub issue](https://github.com/adityajha2004/study-whatsapp/issues) with your Windows version, the app version, and what happened. Do not attach your private `data` folder or a QR code. |

## Option B: Run the source ZIP (no Git, but requires Node.js)

Use this only if you want to run the developer version instead of the installer.

1. Download and install the current **LTS** version of [Node.js for Windows](https://nodejs.org/en/download). Keep the installer defaults, then restart your terminal or PC if prompted.
2. Open [the repository page](https://github.com/adityajha2004/study-whatsapp), click the green **Code** button, then **Download ZIP**.
3. In **Downloads**, right-click the ZIP, choose **Extract All**, and open the extracted `study-whatsapp-main` folder.
4. Click File Explorer's address bar, type `powershell`, and press **Enter**. A PowerShell window opens in that folder.
5. Type `npm.cmd install` and press **Enter**. Wait for it to finish. Then type `npm.cmd run app` and press **Enter**. Keep the PowerShell window open while using the app.
6. Follow the linking steps above. To close the developer version, close the app window and then the PowerShell window.

For the source version, private account data is in a `data` folder **inside the extracted project folder**. Never share that folder. If you want to run it again, open PowerShell in the same extracted folder and type `npm.cmd run app` again. The installer and source version use separate data folders and do not automatically transfer linked accounts between them.

## For the repository owner: publish a new installer

On Windows x64, run `npm.cmd ci`, `npm.cmd run typecheck`, `npm.cmd run verify`, then `npm.cmd run dist:win` in the repository folder. The resulting installer is in `release/`. Publish it as an asset on the repository's GitHub Releases page. The source changes belong in the `main` branch; private `data/` and generated `release/` files do not belong in Git history.

Related official help: [WhatsApp linked devices](https://faq.whatsapp.com/378279804439436/), [GitHub Releases](https://docs.github.com/en/repositories/releasing-projects-on-github/about-releases).
