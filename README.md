<h1 align="center">Executor Browse</h1>

<p align="center">
  <a href="https://executor.sh/browse"><img src="https://executor.sh/browse/preview.png" width="760" alt="Your browser, everywhere. Sync your history, bookmarks, and logins across devices."></a>
</p>

<p align="center">
  <a href="https://executor.sh/browse#install">Get Executor Browse</a> ·
  <a href="#pair-two-devices">Pair devices</a> ·
  <a href="#give-an-agent-a-browser">Agent setup</a> ·
  <a href="https://executor.sh/browse/privacy">Privacy</a> ·
  <a href="#contribute">Contribute</a>
</p>

**Executor Browse syncs your browser across devices.** Use the Chromium desktop app, the Chrome extension or the `sq` command-line tool.

Sign in to a dashboard on your laptop. Pick up where you left off on your desktop, or let an agent on your server check the dashboard while your laptop sleeps.

Executor Browse syncs history, bookmarks, cookies and site storage between computers you pair. Each **Identity** holds a separate set of browsing data. You can share Work with your server and keep Personal on your laptop. Some sites will still ask you to sign in again.

## Get started

| Where you want to browse | What to install |
| --- | --- |
| **Desktop app** | [Download for Mac, Linux or Windows](https://executor.sh/browse#install) · [All versions and checksums](https://executor.sh/browse#releases) |
| **Your existing Chrome profile** | [Executor Browse for Chrome](#keep-using-chrome) and the local `sq` companion |
| **An agent’s computer** | [Headless Chromium and `sq`](#give-an-agent-a-browser) on macOS or Linux |

### Desktop app

Executor Browse is built on Chromium. Group vertical tabs into Spaces, pin favorites and choose **Split Right** to read two pages side by side. Start fresh or choose **Import from another browser** and review which data to bring over, including signed-in sessions.

The app comes with a built-in copy of `sq`, the local sync service. **Google Safe Browsing is off** in these builds. See [how to verify and install a download](https://executor.sh/browse/SKILL.md). The Windows beta is unsigned. Windows may display an unknown publisher warning. Check the SHA-256 under [Versions and checksums](https://executor.sh/browse#releases) before opening Setup.

### Keep using Chrome

Use separate Chrome profiles for work and personal browsing. Switching Identities in the extension can copy the profile’s existing logins and history into the new Identity.

1. Install the [companion](https://executor.sh/browse/install) on the same computer. It supports macOS on Apple silicon or Intel and Linux on x64 or ARM64. The command below leaves your agent settings alone.

   ```sh
   curl -fsSL https://executor.sh/browse/install | bash -s -- --agent none
   ```

2. [Download the Chrome extension](https://executor.sh/browse/executor-browse.zip) and unzip it somewhere permanent. Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and select the folder containing `manifest.json`.
3. Open **Executor Browse** from Chrome’s extensions menu. If it asks for a token, [register the extension ID](docs/companion.md#connect-chrome). Choose an Identity, such as [Work](docs/companion.md#choose-an-identity).
4. Review **Exclude sites or start paused** before you click **Enable Sync**. Unless you start paused, sync begins immediately. Check the connection with `sq status` in a new terminal.

### On iPhone

The [iPhone app](browser/ios/README.md) uses SwiftUI and WebKit. You can build it from source on a Mac and pair it with your other devices.

## Can I watch or stop a headless agent?

A headless browser runs on the agent’s computer. Once logins sync, the agent can work while your laptop sleeps. Pairing doesn’t show you a live window or ask you to approve each action. If you need to supervise, keep the task in a visible browser and check your agent’s approval settings before granting access.

- **Check progress.** On the server, run `sq --identity work --target headless tabs` if your Identity ID is `work`. Use a tab ID with `sq --identity work --target headless snapshot --tab ID` to read the current page text and controls. Keep the output private.
- **Stop the task.** Cancel it in your agent client. On the server, use `sq tokens` and `sq tokens revoke CLIENT_ID` to withdraw its grant. Pausing sync on your laptop leaves the agent’s access intact.
- **Handle two-step verification and device-bound sessions.** Sign in privately on a trusted device, click **Open live sign-in** in Executor Browse when an agent requests sign-in (`browser_request_login`), or run `sq login [--target PEER] <url>` to sign in directly into a host’s Chromium profile with a private live view tunneled over iroh. Never send the agent a one-time code. Sites using Device Bound Session Credentials (DBSC) stay local to the device where you signed in (`sq dbsc` shows local status and protected sites).

## Pair two devices

**Only pair computers you trust.** Pairing lets the other computer receive shared data and control a browser signed in to those accounts. Sync can replace local site data.

In Executor Browse, open Settings, turn on sync and find **Pair a device**. Choose the Identities to share, then **Create pairing code**. On the other computer, choose **Enter pairing code** or run `sq join` if you installed the standalone companion.

Google and YouTube stay on each device in Executor Browse, so sign in to Google once per device. In **Settings → Sync → Keep on this device** you can let them sync or keep other sites here too. A site you keep neither leaves this device nor accepts a copy from another one, and its saved copy is erased. Nobody is signed out. Bookmarks and history still sync.

To share just Work from Chrome with a [headless server](#give-an-agent-a-browser), use the standalone CLI on both computers.

1. On your laptop, run `sq identities` and find the ID for Work. If it’s `work`, run `sq pair --share work`. Omitting `--share` shares **all current Identities**.
2. On the server, run `sq join` and paste the code at the prompt. It works once and expires in 15 minutes. Keep it out of chat and shell history.
3. Run `sq peers` on both computers. Visit `https://example.com/` in your Work profile on the laptop. On the server, run `sq --identity work history --q example.com` to check for the visit. Wait for the first sync to finish before closing the laptop.

## Give an agent a browser

You can try this without pairing or signing in. Install Chrome or Chromium on the Mac or Linux machine where the agent runs. As a regular user, run the headless installer there.

```sh
curl -fsSL https://executor.sh/browse/install | bash -s -- --headless --agent none
```

The installer starts Chromium in a separate profile. In a new terminal, open a test page. Use the returned `tabId` in place of `ID` for the next two commands. The snapshot should include **Example Domain**.

```sh
sq --target headless open https://example.com/
sq --target headless snapshot --tab ID
sq --target headless close-tab ID
```

On a headless form, use the `ref` returned for a control in the latest snapshot of that tab. For example, if the field has ref `@e1`, run `sq --target headless type "Sample" --tab ID --selector @e1`. Use the button’s ref with `sq --target headless click --tab ID --selector REF`. Take a fresh snapshot after navigation or if the page replaces a control.

To connect an agent over **Model Context Protocol (MCP)**, use **Agent Access** in Executor Browse or [create a scoped token with the companion](docs/companion.md#connect-an-agent). For the standalone companion, name the stdio server `executor-browse`, run `sq mcp` and supply the token as `SQ_TOKEN` through your client’s secret manager. Reconnect and check for `browser_open_tab`.

## What gets shared

Executor Browse encrypts sensitive sync data on disk with a separate key for each Identity. Connections between peers are end-to-end encrypted. There’s no central store for browsing data. When a direct connection fails, iroh relays can forward encrypted traffic and see connection metadata such as IP addresses and timing.

Paired devices can pass data on to other authorized peers. A server administrator may be able to read its browser profile. An agent can act as you, and its provider may retain page content or screenshots.

To stop a pairing, use `sq peers` to find the device and `sq revoke NODE_ID` to remove it. Revoke agent tokens separately. Earlier copies remain on other devices. If you lose a device, sign out its sessions at the affected sites. See the [privacy policy](https://executor.sh/browse/privacy) and [sync and recovery guide](docs/companion.md#manage-synced-data).

## Contribute

To [report a bug](https://github.com/UsefulSoftwareCo/executor-browse/issues), include your OS, the versions of Executor Browse and `sq`, steps to reproduce and what you expected. Use a fresh profile and example sites. Keep cookies, tokens, pairing codes and private URLs out of issues and pull requests.

| Area | Start here | First check from the repository root |
| --- | --- | --- |
| CLI, sync and MCP | [Rust source](src/) · [Integration tests](tests/) · [Protocol](src/protocol.rs) | `cargo test --locked --lib` |
| Chrome extension | [Extension source](extension/) · [Site exclusions](tests/site-policy.mjs) | `node --test tests/site-policy.mjs` |
| Desktop interface | [Shell development](browser/shell/README.md) | `bun install --frozen-lockfile && bun run test:shell` |

For a pull request, include a focused test and describe how you verified the change. See the [development guide](docs/development.md) for the Chromium build, iPhone app, packaging and additional checks.

## License

Original Executor Browse code is available under the [MIT License](LICENSE). Third-party code and artwork retain their own terms. See the [Chromium notices](browser/chromium/README.md#licensing), [browser icon credits](browser/shell/src/browser-icons/README.md) and [Public Suffix List](extension/public-suffixes.js).
