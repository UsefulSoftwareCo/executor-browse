# Executor Browse runtime and updates

These steps apply to builds that list `run`, `host` and `service` in the browser’s `--help` output. For builds with a unified `sq` companion and Identities, see the [setup guide](https://executor.sh/browse/SKILL.md).

Set `SQ` to the browser executable for your installation. The bundled companion uses a separate variable, `SQ_ENTRY`.

- **Portable Linux** — From the extracted version directory, set `SQ="$PWD/malleable-browser/executor-browse"` for 0.2.5 and later or `SQ="$PWD/malleable-browser/malleable-browser"` for earlier versions. Set `SQ_ENTRY="$PWD/malleable-browser/sq"`.
- **Debian or Ubuntu** — Set `PACKAGE` to the package name from the [verified APT index](https://executor.sh/browse/SKILL.md). Use `SQ=/usr/bin/executor-browse` for 0.2.5 and later or `SQ="/opt/$PACKAGE/malleable-browser"` for earlier versions. Set `SQ_ENTRY="/opt/$PACKAGE/sq"`.
- **Apple silicon** — [Verify the installed app](../../../site/pages/mac.md) and set `APP` to its absolute path. Read `EXECUTABLE=$(plutil -extract CFBundleExecutable raw "$APP/Contents/Info.plist")`, then set `SQ="$APP/Contents/MacOS/$EXECUTABLE"` and `SQ_ENTRY="$APP/Contents/Helpers/sq"`.

Check that `test -x "$SQ"` succeeds. The `--version` output identifies Chromium. Use the signed release catalog or package metadata for the Executor Browse version.

Use `"$SQ" run` for a desktop window or `"$SQ" run --headless` for an unattended browser. Both modes use the same browser and an isolated hosting worker. Choose one mode per installation. The browser process owns a private local control socket and serves MCP at `http://127.0.0.1:7520/mcp`.

## Check startup

Run `"$SQ" host status` as the browser owner. This read-only check reports `mcpPort` and, once an account exists, `deviceId`. It can run during startup without creating a profile or taking the browser’s startup locks. Wait for `transportReady` and look for the intended device in `connectedDevices`. A local-only browser reports `running: false` because that field tracks the encrypted network listener.

On macOS, a Keychain prompt can pause startup even for a headless service. If the listener is ready but the device is missing from `connectedDevices`, have the owner check the signed-in desktop and review the prompt. Check status again before starting another process.

If `cookieEncryptionAvailable: false` appears in status, sign-ins may disappear on restart. Quit Executor Browse and launch it from a signed-in desktop with access to the system key store. Check status again before signing in.

On 0.2.0, wait for `GET /.well-known/oauth-protected-resource/mcp` on the local MCP port to return the expected resource URL before running any management commands. An early status check in that release can block startup.

For a foreground headless launch, press Ctrl+C or send SIGINT to the specific browser process. Wait for it to finish saving changes and exit before restarting. Quit the app to stop desktop use. If hosting keeps it running after the last window closes, use `"$SQ" host stop`.

## Agent access

Use `executor-browse` as the MCP server key. Interactive clients discover OAuth from the MCP challenge, register a callback and request an authorization code with S256 PKCE. In Executor Browse Settings → Agent Access, choose **Review request** if shown. Verify the client name and callback before choosing **Approve** for a request you started. An approval lasts ten minutes from the request, and a code is good for one exchange within a minute of issue.

Run management commands as the browser owner while Executor Browse is running. Use `--user-data-dir` only when launching the browser. If set, `SQUISHY_PROFILE` and `BROWSER_DATA_DIR` must match the running browser.

For an unattended client, capture the JSON output of `"$SQ" mcp token create --name terminal` in private. Store its one-time `token` value in the client's secret manager and use it as the bearer token. Each token grants full browser access on this machine and its connected devices. Keep it out of logs.

Save the `clientId` for revocation. It matches the client’s `id` in `"$SQ" mcp token list`. Entries with `revokedAt` have already lost access. If `hasMore` is true and `"$SQ" --help` lists `--offset`, use `"$SQ" mcp token list --offset 100` for the second page. Advance by 100 for each further page. The 0.2.0 CLI can only list the first page. Revoke access with `"$SQ" mcp token revoke CLIENT_ID`.

After the MCP handshake, call `browser_devices`. Choose the intended browser from `result.structuredContent.devices`. Its `endpointId` is `device:` followed by the `deviceId` reported by status. Pass the full `endpointId` to `browser_list_tabs` and require the same ID and a `windows` array in the response. Specify that endpoint when opening, inspecting and closing a disposable tab. Otherwise listing favors interactive browsers and opening a tab favors headless ones.

## Optional terminal client

The bundled `sq` executable is the compiled Rust sidecar and terminal client. Check that `test -x "$SQ_ENTRY"` succeeds and the running browser lists `browser_action` in its MCP tools before using it.

Use `"$SQ_ENTRY" skill` to see the commands. Inject `SQ_TOKEN` privately, set `SQ_MCP_URL` if the port differs from 7520 and export a unique `SQ_SESSION` for each task. Choose an endpoint from `"$SQ_ENTRY" devices`. Run `"$SQ_ENTRY" end` before revoking access so the session can close its own tabs.

## Hosting and pairing

An agent on the server can use local MCP without pairing another browser. For remote agent-only access, forward loopback to the same port over a private authenticated tunnel. The server checks the HTTP Host header, including the port. Pair browsers only with the owner's agreement to share control and sync signed-in sessions, cookies, site storage, bookmarks and history. Pairing can replace local site data and share changes made while disconnected. Open tabs and window layouts stay local.

Connect the devices to a trusted LAN or private VPN. On the designated host, run `"$SQ" host enable` or choose an active private IPv4 address with `"$SQ" host enable --host-ip IP`. The same option works with `host restore`. Executor Browse supports RFC 1918 addresses and 100.64.0.0/10, including Tailscale. The local MCP and encrypted sync listeners use the same port, defaulting to 7520. Set `mcpPort` in `config.json` or override it with `SQUISHY_MCP_PORT` on both machines. The browser reads `MALLEABLE_CONFIG`, then the XDG malleable config or the legacy `~/.malleable/config.json`. On first setup, `hostEnabled` seeds the account. Subsequent launches use the saved account setting. Set `hostTailscaleHost` (or `SQUISHY_HOST_TAILSCALE_HOST`) to select a private IP or DNS name for hosting or as the default destination for `connect`. Configuring a host before launch takes effect when Executor Browse starts.

If `userDataDir` gives the desktop a separate profile, select the account explicitly while Executor Browse is stopped. Run `"$SQ" host enable --headless` before `"$SQ" service install`, or use `SQUISHY_PROFILE="/absolute/desktop/path" "$SQ" host enable` for the desktop. Use the same selector for status, disable and connect. While the desktop is running, commands targeting the headless service are rejected.

1. On the joining machine, confirm hosting is disabled and there is no saved host. Look for **Connect to a host** in Executor Browse Settings → Hosting & Sync and check `"$SQ" --help` for `--pair-code-stdin`. If neither is available, stop and report that this build has no private pairing method. Avoid `--pair-code CODE` because it exposes the code in process listings.
2. With Executor Browse running on the host, run `"$SQ" pair`. The bundle includes a host address and a single-use code valid for five minutes. The code includes the public key fingerprint used to verify the host over TLS. Issuing another code replaces it.
3. In Settings, paste a private pairing link or QR screenshot from the host’s **Create pairing code** screen, or enter the host’s private IPv4 address and code. Verify the address and choose **Connect and sync**. For a CLI that lists `--pair-code-stdin`, run `"$SQ" connect HOST --pair-code-stdin` and write just the code to a private pipe, then close it. A single trailing newline is optional. The CLI also accepts a name that resolves to a single private IPv4 address. Keep the code out of logs, chat and shell history.
4. Run `"$SQ" host status` and check the connected devices. On a paired client, `remoteHost` identifies the saved host and `remoteOnline` tracks its connection. A paired browser reconnects automatically. While the host is unavailable, commands can still reach the local browser. An action interrupted after dispatch can fail and is never replayed automatically.

`"$SQ" host stop` stops remote hosting for this run. `"$SQ" host disable` also disables it on future launches. Both leave saved pairings and previously shared data intact. Local MCP remains available while Chromium is running.

For permanent removal, check `"$SQ" --help` for these commands on each installed build. On the host, match the device ID and network address in `pairedDevices` and run `"$SQ" host revoke DEVICE_ID`. For an ID starting with a hyphen, use the equals form shown in help, such as `"$SQ" host revoke --device-id=-laptop`. This ends the peer's access, even if it was offline, and retires any unused pairing code. On the client, `"$SQ" host disconnect` forgets its saved host and pauses sync. Each browser keeps its current profile and local agent access. Revoking an MCP token is separate.

If `remoteRejected` is true, check the client's identity and address. If `repairRequired` is true, the saved connection predates encrypted pairing or the host identity has changed. Verify the host before pairing again. To pair again with the owner's permission, revoke the old device entry if present, disconnect the client and then issue a new code. The host refuses duplicate device IDs. A temporary network failure only needs reconnection.

After a deliberate disconnect, `restoreRequired: true` means this browser has paused its local sync database. You can still use it locally or join another host. To host here again, first back up the current profile and host data. Review `pairedDevices` and revoke unwanted devices. With the owner’s explicit agreement, choose Restore hosting in Settings or run `"$SQ" host restore`. This can replace current cookies, localStorage and IndexedDB with older copies and allow previously paired devices to reconnect. Use a separate profile and host data directory to start fresh.

## Headless user services

`"$SQ" service install` registers and starts the browser at its current path with launchd or systemd. It uses the service manager's environment. Verify the expected profile and port after installation. User services normally start at login. Linux machines that need unattended startup before login require user lingering.

**Paired devices on 0.2.0.** A page that closes or redirects immediately can leave a localStorage change on just one device. Before stopping either browser, check important changes on the other device. If one is missing, reopen the site on the device where you made the change, let it load, close its tabs there and check the other device again. Preserve both profiles if they still differ. Upgrade both devices before resuming edits.

Before moving Executor Browse or upgrading a 0.2.0 installation in place, inspect its systemd unit or launchd job privately. Stop and preserve a customized service and its overrides for manual migration. Never uninstall or overwrite a customized definition.

For an unchanged generated service, set `OLD_SQ` to the old browser executable. As the service owner, record the absolute profile path and the local headless device ID from `connectedDevices` in `"$OLD_SQ" host status --headless` once the old browser is ready. Run `"$OLD_SQ" service uninstall` and confirm the service stopped before replacing the package. Back up the profile and host data together.

Before restarting, set `SQ` to the new browser executable and run `"$SQ" host status --headless` from the new installation with the service manager’s configuration and data paths. Check the absolute profile path independently of `deviceId`. A fixed `BROWSER_DATA_DIR` can keep the same device ID across profiles. Check the service manager’s `SQUISHY_PROFILE`. Without that override, if both legacy installations have `state.json`, headless mode changes from `desktop/profile` in 0.2.0 to `server/profile` in later builds under the same installation directory. Stop if either value is missing or different. Once the owner confirms both, run `"$SQ" service install` from the final path and verify the device and port again.

## Update channels

Install the first native release explicitly after stopping the alpha browser and uninstalling its user service. Reinstall any service from the final native executable path.

- [Sparkle](../sparkle.md) checks signed updates in the Mac desktop app. Update a headless Mac installation manually.
- [APT](../apt.md) handles updates for Debian and Ubuntu under the machine's normal package policy. Replace portable Linux installations manually.
- [catalog.py](catalog.py) signs native release metadata for agent discovery and verifies both generations. Its public key is independent of the Sparkle and APT keys. The alpha catalog stays frozen. See the [release guide](../README.md) for publication.

## Profiles and recovery

On macOS, desktop launches keep Chromium’s profile selection from 0.2.0. An explicit `--user-data-dir` takes precedence over `userDataDir` in the browser configuration. The default is `~/Library/Application Support/Malleable`. Neither `SQUISHY_PROFILE` nor a launcher’s `state.json` redirects the Mac desktop profile.

For headless services and Linux desktop launches, locate the installation by its `desktop/state.json` or `server/state.json` in the user data directory (`$XDG_DATA_HOME` or `~/.local/share` on Linux, `~/Library/Application Support` on macOS). Both `--headless` and the legacy `--server` flag select a previous `server` installation when its `state.json` exists. Use the same flag for management commands. Keep the profile, `state.json` and host data outside `versions`.

In 0.2.0, if both legacy installations have `state.json`, only `--server` selects the old server. Use `"$SQ" run --server` for that profile and verify the device ID before switching to a persistent service.

An explicit `--user-data-dir` takes precedence over `SQUISHY_PROFILE`. Otherwise, existing launcher installations with `state.json` retain their installation profile. A fresh desktop install honors `userDataDir` in the browser configuration. Headless launches ignore that desktop setting. No profile files are copied.

The bundled `sq` sidecar keeps its data in the subdirectory of `<UserDataDir>` that contains `sync-recovery.key`. Back up the entire user data directory, including that subdirectory and the browser profile. Earlier hub bearer tokens cannot authorize native MCP requests. Issue new agent credentials after the upgrade.

Before switching versions, stop the browser and user service. Back up the complete profile and host data together. There is no automatic rollback after a failed launch. To recover, reinstall a previous verified package and restore its matching backup if data compatibility requires it. Confirm the same device ID in `"$SQ" host status`, verify agent access and restart any user service.
