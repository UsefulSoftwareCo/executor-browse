---
name: squishy-browser
description: Install or verify Executor Browse on desktop, in Chrome or on a headless server. Pair selected Identities and connect an approved agent through sq or MCP.
---

# Set up Executor Browse

Choose the requested setup. Default to the local desktop app. Confirm the machine and owner before installing. Ask separately before importing data, configuring an agent, sharing an Identity, changing a service or restoring data. Keep tokens, tickets, browsing data and private URLs out of chat and logs.

- **Executor Browse** — Choose a compatible build from the verified download catalog below. Unified packages already include and supervise `sq`. Skip the companion installer. Google Safe Browsing is off.
- **Executor Browse for Chrome** works with Chrome, Arc, Helium or Brave. Sync uses the local `sq` companion and matching Chrome extension on the same computer.
- **Headless Chromium** runs on the machine where your agent works. Start with a separate browser profile. Pair only if needed.

Squishy is now **Executor Browse**. Keep existing profiles, pairings and `sq` commands. Download URLs, signed catalogs and some filenames still use the old name.

## Install the `sq` companion

Check for an existing `sq` installation first. Run its absolute path with `--help` to rule out unrelated programs named `sq`. On macOS (Apple silicon or Intel) and Linux (x64 or ARM64), install Chromium and use Bash for the [installer](https://squishy.software/sq/install).

```sh
curl -fsSL https://squishy.software/sq/install | bash
```

For immediate startup on a server, use this **instead** of the command above.

```sh
curl -fsSL https://squishy.software/sq/install | bash -s -- --headless
```

The installer verifies SHA-256 using the same HTTPS host, installs `~/.local/bin/sq`, writes a `0600` control token in `~/.squishy/local.token`, and starts the unified `sq` service (with encrypted storage for each Identity, `iroh` P2P sync, and `sq mcp`). It can configure detected MCP clients. For CLI only, use `bash -s -- --agent none` or append `--agent none` after `--headless`. Reopen the terminal and reload MCP. Check `sq doctor`. Use `sq stop`, `sq start`, and `sq update` to manage the service. `sq uninstall` leaves browser data and the extension in place.

## Unified setup

Verify `sq --help` lists `identities`, `pair`, `join`, `tokens` and `conflicts` (run `sq update` if an older build is installed). Never run two services on the same port or against one profile.

### Start a unified browser

- **Executor Browse** — Start the installed app, check the bundled executable and use Settings to manage Identities, pairing and Agent Access. Use the app’s configured loopback port and a scoped agent token. Leave the app’s private control token alone.
- **Chrome companion** — Install `sq` above or run `sq serve --no-browser` locally. Check `sq status` from a second terminal. See the extension steps below.
- **Headless** — Install Chromium on the server, then install with `--headless` or run `sq serve` as an unprivileged user. Check `sq status` and test a disposable tab. Check that the service stays available after logout and explain how to stop it.

The unified daemon uses loopback port 7543 by default (7520 when bundled inside Executor Browse). Match `SQ_PORT` and `SQ_DATA_DIR` across its commands if customized. Keep the local API private.

### Executor Browse for Chrome

While the Chrome Web Store listing is under review, use the [extension ZIP](https://executor.sh/browse/executor-browse.zip). Use a dedicated profile and review the [privacy policy](https://executor.sh/browse/privacy) with the owner first. Cookies and site storage may unlock accounts and private messages. Sync can replace local site data and forward changes to other authorized peers.

1. Install the companion on the same machine. Download and unzip the extension into a permanent folder.
2. Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked** and select the folder containing `manifest.json`.
3. Click **Executor Browse** to connect through Native Messaging. If prompted for a token, run `sq install --extension-id ID` with the ID Chrome shows for the unpacked extension, then click **Check connection**. Keep the control token private.
4. Require the consent screen. Have the owner choose an Identity. Before selecting **Enable Sync**, open **Exclude sites or start paused** to enter any excluded host names, separated by commas or newlines. Each entry covers its subdomains. Choose **Start paused** to keep the browser disconnected until the owner resumes sync. Without that choice, the first upload starts immediately. **Decline** leaves sync off. Confirm the expected Identity and, after resuming, the client with `sq status`. Excluding sites or removing the extension leaves existing companion and peer copies intact.

For an unpacked ZIP update, check the installed ID in `chrome://extensions` first.

- If the ID is `fpgplhakaeodbmdpikmmnfakohejdmlj`, replace the files in the same folder and click **Reload** on the extension’s card. Restarting Chrome alone can leave the previous background worker running. Check the linked Identity, exclusions and pause state.
- For a different unpacked ID, record the Identity, exclusions and pause state locally. Keep the old folder and disable the old copy. Extract the new ZIP into a separate folder and load it there. Chrome treats it as a new extension. Select the same Identity, re-enter exclusions and restore the pause choice **before enabling sync**. Leave the old copy disabled. If you need to switch back, disable the new copy first.

### Share one Identity

Each Identity has its own key to encrypt sync data at rest. Use separate Chrome profiles for Personal and Work. In Executor Browse, assign each Space to the corresponding Identity. Headless uses an isolated profile per Identity. Check `sq identities` before creating one. For example, if Work is missing and requested, use `sq identities create Work --id work`.

1. Verify both devices and review existing peers with `sq peers`. Share only where the site and account owner permit it. On the device holding Work, have the owner run `sq pair --share work` privately. Omitting `--share` grants all Identities.
2. Transfer only the single-use `sq-pair:...` ticket through a private channel. On an installed device, use the pairing UI or run `sq join` and enter the ticket at the prompt. The ticket in `sq join TICKET` or `--join` may appear in shell history and process listings. Use the prompt on shared machines. Never ask the owner to paste the ticket into chat.

   On a new private server with an installer that supports `--join`, the owner can install and pair in one command. Replace `<ticket>` (including the brackets) with the private code. If the option is unavailable, install with `--headless` alone and use `sq join`.

   ```sh
   curl -fsSL https://squishy.software/sq/install | bash -s -- --headless --join <ticket>
   ```

3. Confirm the intended peer on both devices and verify only the selected Identities synced. Encrypted iroh peer-to-peer sync needs no account, LAN address or port forwarding. Keep the server and agent awake. If a connection drops, check `sq status` and `sq peers` before pairing again.
4. Cookies and storage move as a single version per site. If offline edits diverge, inspect `sq --identity work conflicts`. With explicit approval, run `sq --identity work conflicts restore ID` to replace the active version or `sq --identity work conflicts dismiss ID` to discard the alternative. Some sites require a new login.
5. Confirm the exact node and impact before `sq revoke NODE_ID`. Revocation stops future sync through that pairing. Current data stays on both devices, but the local conflict history from that peer is removed. Check other grants. Invalidate exposed sessions at the sites themselves.

### Connect a unified agent

A token can grant control of signed-in accounts. Create a scoped grant in Agent Access or have the owner run `sq tokens create coding --allow work` privately. Without `--allow` the default covers all Identities. Inject only the scoped token as `SQ_TOKEN` through the client’s secret manager. Never give an agent the daemon’s local control credential.

Use the verified executable with argument `mcp` (`sq mcp`) as the stdio server, or configure authenticated HTTP MCP at `http://127.0.0.1:7543/mcp` with the actual port. Verify `tools/list`, then check `browser_status`, `browser_contexts` and `browser_devices`. For a disposable test, use these MCP calls after initialization, substituting the approved Identity and target.

```jsonl
{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"browser_list_tabs","arguments":{"identity":"work","target":"headless"}}}
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"browser_open_tab","arguments":{"identity":"work","target":"headless","url":"https://example.com/"}}}
```

Use the same Identity and target with the returned `tabId` for `browser_snapshot` and `browser_close_tab`. Scoped agent tokens work through MCP. Ordinary CLI commands require the local operator’s control credential. The operator can run `sq --identity work --target headless open https://example.com/`, then `sq --identity work --target headless snapshot --tab ID` and `sq --identity work --target headless close-tab ID`. Confirm “Example Domain”. Other targets include `native` and `extension`. Revoke temporary grants with `sq tokens revoke CLIENT_ID` and verify with `sq tokens`.

**Stop here for Chrome or Headless.** Report what was installed, tested and authorized, and how to stop it.

## Choose one Executor Browse build

Check the OS and CPU. Use `darwin-arm64` for Apple silicon and `linux-x64` for Linux x86-64. Stop if the requested platform, version or feature is unavailable.

<!-- WINDOWS -->

Prefer [native releases](https://squishy.software/browser/native-releases.json) from 0.2.0 onward. Check the bundled executable’s capabilities before using unified features. [Alpha releases](https://squishy.software/browser/releases.json) use a different setup. An earlier alpha Linux server needs the matching browser and hub.

Choose the newest compatible release per target. For a requested older version, substitute its exact published version. Use one install method. Choose the platform’s signed package channel where available or download a verified archive in a fresh private directory.
