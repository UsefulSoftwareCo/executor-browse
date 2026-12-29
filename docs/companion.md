# The Executor Browse companion

[Getting started](../README.md) covers installation and pairing. These commands are for the standalone `sq` service. Executor Browse manages its own copy. Use the app’s Settings for pairing and agent access.

## Connect Chrome

The [installer](https://executor.sh/browse/install) downloads the macOS or Linux binary, checks its SHA-256 against a manifest from the same HTTPS host and installs it at `~/.local/bin/sq`. It starts a background service. Check that `sq --help` lists `identities`, `pair` and `join`, since other programs use the same name. Use the full path if necessary.

If the unpacked extension asks for a token, open `chrome://extensions` and copy the ID from **Executor Browse**. Replace `ID` below with that value. Register only an extension you trust. This lets it connect through Chrome’s native messaging system.

```sh
~/.local/bin/sq install --extension-id ID --agent none
```

Click **Check connection** in the extension. Keep the local control token private. If the connection fails, try `~/.local/bin/sq doctor`. For instructions on updating an unpacked extension while preserving your exclusions, see the [installation guide](https://executor.sh/browse/SKILL.md).

## Choose an Identity

Run `sq identities` first. If Work doesn’t exist, create it with `sq identities create Work --id work`. Select Work in a dedicated Chrome profile before enabling sync. An Identity has its own encrypted sync records and its own Chromium profile for headless commands. Changing the Identity linked to Chrome leaves that Chrome profile’s contents in place.

Commands use the default Identity unless you specify one. Use `sq identities default work` to change the default or `sq identities bind CONTEXT_ID work` to associate a browser context with Work.

Pair from the computer holding the data. Repeat `--share` for each Identity you want to share. Pairing the same devices again replaces the previous selection on both computers. Prefer `sq join` and its private prompt. A code passed directly to the installer with `--join` can appear in shell history and process listings.

## Connect an agent

1. On the computer where the agent runs, check `sq identities` for the intended Identity. After pairing, confirm the expected peer with `sq peers`.
2. In a private terminal, run `sq tokens create coding --allow work` to grant access to Work. Keep the returned token out of chats, screenshots and source control. Omitting `--allow` gives access to all current **and future** Identities.
3. Add a stdio MCP server named `executor-browse`. Set the command to the absolute path of the installed `sq` and give it the single argument `mcp`. Use your client’s secret manager to set `SQ_TOKEN` for that process. Without it, the bridge can use the local operator’s control token. An agent with shell access as the same OS user may also be able to read that file.
4. Reload MCP. Ask the agent to use Identity `work` and target `headless` to open `https://example.com/`, read the heading and close only the tab it opened. Check for **Example Domain**.

Review access with `sq tokens`. Use `sq tokens revoke CLIENT_ID` to remove a grant. Deleting an Identity removes it from scoped grants. Access to other granted Identities continues.

The installer can also configure Codex, Claude Code, Cursor and OpenCode. The [quick start](../README.md) uses `--agent none` so you can set up scoped access yourself. Installer options include `--no-modify-path` to leave shell profiles alone and `--no-start` to install without starting the service.

## Find a page in your history

Run `sq --identity work history --q example.com` to search the titles and URLs in your synced Work history. A page can still appear here after you close its tab. Keep the results private.

## Find a tab

| Command | What it shows |
| --- | --- |
| `sq --identity work tabs --synced` | The last tab list shared by each browser, including offline browsers |
| `sq --identity work --target headless tabs` | Tabs open in the local agent browser |
| `sq --identity work --target DEVICE tabs` | Tabs available for commands on a paired computer, by name or ID from `sq peers` |

A synced tab is a record of a page. To act on a live tab, keep the same Identity, target and tab ID across commands. For remote commands, check `peerTarget` in the response. It can be `native`, `extension` or `headless`. When Chrome closes or the extension pauses, a standalone companion can answer from its headless browser instead. Reopen Chrome or resume sync to reach Chrome tabs again.

## Manage synced data

Run `sq cookies`, `sq origins`, `sq bookmarks` or `sq history` privately to inspect synced data. Even a list of domains can reveal browsing activity.

- **Exclusions** apply to a site and its subdomains in one Chrome profile. If you allow the site again, the current data can sync, including visits and bookmarks saved during the exclusion.
- **Sites kept on this device** neither sync nor accept copies from other devices. Run `sq local-sites keep example.com` to keep one, which also erases the copy saved for sync, `sq local-sites sync example.com` to sync it again and `sq local-sites` to see the list. `sq local-sites google keep` covers Google and YouTube under every country name. The desktop app keeps them by default. The standalone companion doesn’t. Other devices keep what they already have.
- **Site updates** can replace local storage, including IndexedDB databases another device deleted or upgraded. Large files transfer in chunks. An interrupted transfer leaves the last complete snapshot available.
- **Failed restores** can offer **Try again** or **Dismiss update**. Dismissing keeps this device’s data and skips that version. After an interruption, **Recover data** restores the original before you apply a waiting update. If you excluded the site, allow it again to recover its data.
- **Conflicting edits** can leave an alternative version. Review `sq --identity work conflicts` before choosing `sq --identity work conflicts restore ID` to replace the active version or `sq --identity work conflicts dismiss ID` to discard the alternative.
- **Deleted Identities** pause sync for linked profiles. Unlink and select an Identity to reconnect. Reusing an ID won’t bring back the old recovery copy.

Pausing the extension stops sync for that profile. Other peers and agent grants remain active. Revoking a pairing stops that link and leaves copies on both ends. Check other devices that can still pass along updates. See the [privacy policy](https://executor.sh/browse/privacy) for removal steps.

## Run and maintain the service

A desktop install starts Chromium when a browser command needs it. The `--headless` installer starts it immediately. On Linux, run as a regular user with Chromium’s sandbox enabled. On systems with restricted user namespaces, a distribution package or Google Chrome Debian package may work where a downloaded executable cannot. To choose a specific Chromium executable, set `SQ_CHROME` to its absolute path before running `sq restart`.

- Use `sq doctor` to diagnose installation, MCP entries, service health and browser detection. If startup fails, review `service.log` privately using the path in the error message.
- Use `sq stop`, `sq start` and `sq restart` to control the service. An MCP client can start it again. The installer adds no boot or login entry. Check that the server stays awake and that the service survives logout.
- Run `sq update` to fetch a stable CLI and restart a running service, or `sq update --from /path/to/sq` for a trusted local build.
- After updating to 0.7.22 or later, `sq` may once ask you to close a browser left over from an older version: `Another program (process 1234) is using the browser profile`. If that is not a browser you are using, run `kill 1234` with the number from the message and try again. From then on, `sq` closes a browser that it left behind by itself. This applies to macOS and Linux.
- Run `sq uninstall` to stop the service and remove the installed binary, matching MCP entries and installer-owned PATH edits. It leaves the extension, edited entries and browser data in place.
