## Before upgrading from 0.2.0

**Paired devices on 0.2.0.** A page that closes or redirects immediately can leave a localStorage change on just one device. Before stopping either browser, check important changes on the other device. If one is missing, reopen the site on the device where you made the change, let it load, close its tabs there and check the other device again. Preserve both profiles if they still differ. Upgrade both devices before resuming edits.

**User services.** Before replacing any files, even at the same path, inspect the systemd unit or launchd job privately. Stop and preserve a customized service and its overrides for manual migration. Never uninstall or overwrite a customized definition.

For an unchanged generated service, set `OLD_SQ` to the old browser executable. While the old service is running and ready, run `"$OLD_SQ" host status --headless` as its owner. Record the local headless device ID privately from `connectedDevices` and record the absolute profile path and port the service is using. Run `"$OLD_SQ" service uninstall` and confirm it stopped before replacing the package. Back up the profile and host data together.

<!-- NATIVE STARTUP -->

## Start Executor Browse

Open the installed app. Check a fresh tab before importing anything. Use the native importer only for data and profiles the owner selects. Choose an Identity for each Space before enabling sync. For a bundled `sq` with `identities`, return to **Unified setup** above. Use the absolute `SQ_ENTRY` path for CLI and MCP. Verify the app’s status and port before granting access. Never start a second daemon or point an Identity at an older hub database.

## Earlier native builds and service recovery only

Use the following instructions only when the installed browser advertises the earlier `host` and `service` commands. They describe the older local MCP protocol and upgrades within that generation. They do not migrate data to unified Identities.

As the browser owner, check `"$SQ" --help` for the installed commands. If you set `SQUISHY_PROFILE` or `BROWSER_DATA_DIR`, use the same absolute paths for the browser and management commands.

**Upgrading from an alpha.** Install the native package explicitly. Before reusing a hub database, get the owner’s approval, stop both alpha services and back up the profile, hub data and keys. Set `BROWSER_DATA_DIR` to the original hub directory. Inject the original `BROWSER_ENCRYPTION_KEY` through the server’s secret manager on first launch. Stop if the key is rejected. Keep the same directory across restarts. Issue a new MCP token for the native browser.

**Before restarting an upgraded service**, run `"$SQ" host status --headless` as the service owner with the same configuration and data paths the service manager uses. Compare `deviceId` with the recorded device while the browser is stopped. Independently confirm the absolute profile path. A fixed `BROWSER_DATA_DIR` can keep the same device ID even when the profile changes.

Check the service manager’s `SQUISHY_PROFILE` override first. Without it, use the recorded profile path to locate the installation in the owner’s data directory (`~/Library/Application Support` on macOS, `$XDG_DATA_HOME` or `~/.local/share` on Linux). If both `desktop/state.json` and `server/state.json` exist there, `--headless` changes from `desktop/profile` in 0.2.0 to `server/profile` in later builds. Use `--server` for the old server in 0.2.0, including on management commands. Stop if either the path or device ID differs or is unknown. Resolve both with the owner before starting or reinstalling the service.

For a running browser, go straight to the startup checks. Otherwise pick **one** launch method.

- **Desktop** — Open the installed app or run `"$SQ" run`. Check that a new tab opens. Quit the app to stop it.
- **Headless** — On an approved server use `"$SQ" run --headless` in the foreground. Press Ctrl+C or send SIGINT to the browser process you started. Wait for it to exit so it can save changes.
- **Persistent headless** — After stopping any foreground browser, run `"$SQ" service install` from the final install path. This starts a user service with launchd or systemd. Check its profile and port because the service manager supplies its environment. Verify it survives disconnecting the setup client. Run `"$SQ" service uninstall` to stop and remove it. Before moving the installation, uninstall the service and reinstall it from the new path after the move.

### Startup checks

Use the configured port in place of 7520 if it changed. Allow up to a minute for startup and check the process is still running.

1. Wait for a GET to `http://127.0.0.1:7520/.well-known/oauth-protected-resource/mcp` to return `resource` equal to `http://127.0.0.1:7520/mcp`. This avoids running management commands while the browser is still opening its profile.
2. From another terminal with the same `SQ` path, run `"$SQ" host status`. Use the same mode flag as the server for all its management commands. Wait for `transportReady: true` and the intended device in `connectedDevices`. Check `mcpPort` and `deviceId` when present. The `running` flag describes **remote hosting**. It stays false for a local-only browser.
3. If startup fails, check the running user, profile and port before starting another process. For a port conflict, set `mcpPort` in the browser’s `config.json` to an unused port, check for a service manager override and update the MCP URL. A fresh profile or unexpected device ID warrants checking the original data paths before signing in or pairing.

If `cookieEncryptionAvailable: false` appears in status, sign-ins may disappear on restart. Quit the browser and launch it from a signed-in desktop with access to the system key store. Check status again before signing in.

### Connect an agent to an earlier native build

With approval, configure an HTTP MCP client for `http://127.0.0.1:7520/mcp`. Keep MCP on loopback. Agent access grants full control of this browser and connected devices, including signed-in accounts.

- **Interactive** — Start OAuth in the client. In the browser’s Settings → Agent Access, choose **Review request** if shown. Verify the client and callback. Choose **Approve** only for a request you started.
- **Unattended** — Capture the JSON output of `"$SQ" mcp token create --name terminal` privately. Send only its `token` field to the client’s secret manager for bearer authentication. The token appears once. Keep it out of command arguments, chat and logs. Save `clientId` for revocation. It matches the client’s `id` in `"$SQ" mcp token list`. Entries with `revokedAt` have already lost access. Revoke temporary access with `"$SQ" mcp token revoke CLIENT_ID` when done.

After MCP initialization, check `tools/list`. Send each line below as a separate JSON POST to `/mcp` with bearer authentication. Call `browser_devices` first. Pick the intended device by role and identity from `result.structuredContent.devices`. Substitute its full `endpointId` for `ENDPOINT_ID` in the second request. Keep returned tabs and URLs private.

```jsonl
{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"browser_devices","arguments":{}}}
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"browser_list_tabs","arguments":{"endpointId":"ENDPOINT_ID"}}}
```

Require the same `endpointId` and a `windows` array in the second result. Listing tabs favors interactive browsers and opening tabs favors headless ones. Pass the same `endpointId` to both.

For a disposable page, call `browser_open_tab` with its `url` and the chosen `endpointId`. To select a particular identity, pass its `contexts[].id` from `browser_contexts` as `contextId` when opening the tab. Use the returned `targetId` and `endpointId` for `browser_snapshot` and `browser_close_tab`. Close only the tab you created.

For HTTP 401 check the token and active profile. Each paired browser has its own local agent credentials. If a token is lost, revoke its client before creating another one. For HTTP 403 check the loopback URL and port. For HTTP 503 during startup, wait for the interval in `Retry-After` and check `browser_devices` with the same token. If the connection drops mid-action, inspect the current state before retrying.

### Optional terminal control with `sq`

Use the standalone executable only if `test -x "$SQ_ENTRY"` succeeds and the running browser advertises `browser_action` in MCP `tools/list`. Earlier packages can use the direct MCP instructions above. The executable includes its runtime. Run `"$SQ_ENTRY" skill` for examples. Using the absolute path avoids collisions with other tools named `sq`.

Inject the bearer token as `SQ_TOKEN` through a secret manager. If the port changed, export `SQ_MCP_URL` with the full loopback MCP URL. Set `ENDPOINT_ID` to the device chosen above, `TEST_URL` to a disposable HTTP or HTTPS page and `EXPECTED_TEXT` to text on it. This check uses a fresh session and closes its own tabs on exit.

```sh
(
  set -eu
  test -x "$SQ_ENTRY"
  SQ_SESSION=$(python3 -c 'import uuid; print(uuid.uuid4())')
  export SQ_SESSION
  trap '"$SQ_ENTRY" end' EXIT
  "$SQ_ENTRY" --device "$ENDPOINT_ID" open "$TEST_URL"
  "$SQ_ENTRY" wait --text "$EXPECTED_TEXT"
  "$SQ_ENTRY" snapshot -i
)
```

For ongoing work, give each task a unique `SQ_SESSION`. Use fresh snapshot references after page changes. Run `"$SQ_ENTRY" end` before revoking temporary access.

## Retire an earlier native pairing

Before changing versions, check `pairedDevices` and confirm all changes have arrived. Use `"$SQ" host disable` to stop future hosting. Preserve existing data and agent credentials for recovery. **Connect to a host** and `connect HOST --pair-code-stdin` belong to older releases. Some builds have no private pairing method. Do not create another legacy pairing with `"$SQ" pair` or pass credentials through process listings. Use the unified ticket steps only after verifying support on both devices.

### Remove a device or recover a rejected pairing

Confirm the owner wants to remove the pairing. Check `"$SQ" --help` on each device first. Earlier builds lack these commands.

1. On the host, match the device ID and address in `pairedDevices`. Run `"$SQ" host revoke DEVICE_ID`. For an ID starting with a hyphen, use the equals form shown in help, such as `"$SQ" host revoke --device-id=-laptop`. Verify the entry is gone. Revocation works even for an offline device and invalidates the current pairing code.
2. On the client, run `"$SQ" host disconnect` and verify `remoteHost` is gone. This forgets its host. Removing access on the host still requires revocation. Both sides keep their local data and local agent credentials.
3. For a fresh pairing after `remoteRejected: true` or a duplicate device ID, remove any remaining entry and saved host first. Create a new code only after revocation, then repeat the connection checks. For a temporary outage, let the client reconnect without removing the pairing.

If status reports `restoreRequired: true` after a disconnect, keep using the browser locally or pair with a host. Restoring hosting here can overwrite current cookies and site storage with older copies and give previously paired devices control again. Back up the profile and host data, review `pairedDevices` and get the owner’s explicit approval before running `"$SQ" host restore`.

## Recovery

After a failed upgrade, stop the browser and its service. Preserve the current data. Reinstall the previous verified build and restore its matching backup only with the owner’s agreement. Check the device ID, MCP access and sync destination before reinstalling a service from its final path.

Report the release, installed path, checks, active services and how to stop them. Keep credentials and browsing data private.
