<h1 align="center">Squishy</h1>

<p align="center">
  <a href="https://squishy.software/"><img src="site/pages/squishy.png" width="760" alt="Your browser, everywhere. Sync your history, bookmarks, and logins across devices."></a>
</p>

<p align="center">
  <a href="https://squishy.software/#install">Get Squishy</a> ·
  <a href="#pair-two-devices">Pair devices</a> ·
  <a href="#give-an-agent-a-browser">Agent setup</a> ·
  <a href="https://squishy.software/privacy">Privacy</a> ·
  <a href="#contribute">Contribute</a>
</p>

**Squishy is a Chromium browser, a Chrome extension and a command-line tool for working across devices.**

Sign in to a dashboard on your laptop. Pick up where you left off on your desktop, or let an agent on your server check the dashboard while your laptop sleeps.

Squishy syncs history, bookmarks, cookies and site storage between computers you pair. Each **Identity** holds a separate set of browsing data. You can share Work with your server and keep Personal on your laptop. Some sites will still ask you to sign in again.

## Get started

| Where you want to browse | What to install |
| --- | --- |
| **Squishy Browser** | [Mac · Apple silicon](https://squishy.software/browser/releases/0.2.0/Squishy-Browser.dmg), [Linux · x86-64](https://squishy.software/browser/releases/0.2.0/squishy-browser-linux.tar.gz) or [Windows 11 · x64 · unsigned beta](https://squishy.software/browser/releases/0.7.7/Squishy-Browser-Setup.exe) |
| **Your existing Chrome profile** | [Squishy for Chrome](#keep-using-chrome) and the local `sq` companion |
| **An agent’s computer** | [Headless Chromium and `sq`](#give-an-agent-a-browser) on macOS or Linux |

### Squishy Browser

Squishy Browser is built on Chromium. Group vertical tabs into Spaces, pin favorites and choose **Split Right** to read two pages side by side. Start fresh or choose **Import from another browser** and review which data to bring over, including signed-in sessions.

The app comes with a built-in copy of `sq`, the local sync service. **Google Safe Browsing is off** in these builds. See [all releases](https://squishy.software/#releases) and [how to verify and install a download](https://squishy.software/browser/SKILL.md). The Windows beta is unsigned. Windows may display an unknown publisher warning. Check the SHA-256 under [Versions and checksums](https://squishy.software/#releases) before opening Setup.

### Keep using Chrome

Use separate Chrome profiles for work and personal browsing. Switching Identities in the extension can copy the profile’s existing logins and history into the new Identity.

1. Install the [companion](https://squishy.software/sq/install) on the same computer. It supports macOS on Apple silicon or Intel and Linux on x64 or ARM64. The command below leaves your agent settings alone.

   ```sh
   curl -fsSL https://squishy.software/sq/install | bash -s -- --agent none
   ```

2. [Download the Chrome extension](https://squishy.software/chrome/squishy-chrome-extension.zip) and unzip it somewhere permanent. Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and select the folder containing `manifest.json`.
3. Open Squishy. If it asks for a token, [register the extension ID](docs/companion.md#connect-chrome). Choose an Identity, such as [Work](docs/companion.md#choose-an-identity).
4. Review **Exclude sites or start paused** before you click **Enable Sync**. Unless you start paused, sync begins immediately. Check the connection with `sq status` in a new terminal.

### On iPhone

The [iPhone app](browser/ios/README.md) uses SwiftUI and WebKit. You can build it from source on a Mac and pair it with your other devices.

## Pair two devices

**Only pair computers you trust.** Pairing lets the other computer receive shared data and control a browser signed in to those accounts. Sync can replace local site data.

In Squishy Browser, open Settings, turn on sync and find **Pair a device**. Choose the Identities to share, then **Create pairing code**. On the other computer, choose **Enter pairing code** or run `sq join` if you installed the standalone companion.

To share just Work from Chrome with a [headless server](#give-an-agent-a-browser), use the standalone CLI on both computers.

1. On your laptop, run `sq identities` and find the ID for Work. If it’s `work`, run `sq pair --share work`. Omitting `--share` shares **all current Identities**.
2. On the server, run `sq join` and paste the code at the prompt. It works once and expires in 15 minutes. Keep it out of chat and shell history.
3. Run `sq peers` on both computers. Visit `https://example.com/` in your Work profile on the laptop. On the server, run `sq --identity work history --q example.com` to check for the visit. Wait for the first sync to finish before closing the laptop.

## Give an agent a browser

You can try this without pairing or signing in. Install Chrome or Chromium on the Mac or Linux machine where the agent runs. As a regular user, run the headless installer there.

```sh
curl -fsSL https://squishy.software/sq/install | bash -s -- --headless --agent none
```

The installer starts Chromium in a separate profile. In a new terminal, open a test page. Use the returned `tabId` in place of `ID` for the next two commands. The snapshot should include **Example Domain**.

```sh
sq --target headless open https://example.com/
sq --target headless snapshot --tab ID
sq --target headless close-tab ID
```

To connect an agent over **Model Context Protocol (MCP)**, use **Agent Access** in Squishy Browser or [create a scoped token with the companion](docs/companion.md#connect-an-agent). For the standalone companion, configure `sq mcp` as a stdio server and supply the token as `SQ_TOKEN` through your client’s secret manager. Reconnect and check for `browser_open_tab`.

## What gets shared

Squishy encrypts sensitive sync data on disk with a separate key for each Identity. Connections between peers are end-to-end encrypted. There’s no central store for browsing data. When a direct connection fails, iroh relays can forward encrypted traffic and see connection metadata such as IP addresses and timing.

Paired devices can pass data on to other authorized peers. A server administrator may be able to read its browser profile. An agent can act as you, and its provider may retain page content or screenshots.

To stop a pairing, use `sq peers` to find the device and `sq revoke NODE_ID` to remove it. Revoke agent tokens separately. Earlier copies remain on other devices. If you lose a device, sign out its sessions at the affected sites. See the [privacy policy](https://squishy.software/privacy) and [sync and recovery guide](docs/companion.md#manage-synced-data).

## Contribute

For a bug report, include your OS, Squishy versions, steps to reproduce and what you expected. Use a fresh profile and example sites. Keep cookies, tokens, pairing codes and private URLs out of issues and pull requests.

| Area | Start here | First check from the repository root |
| --- | --- | --- |
| CLI, sync and MCP | [Rust source](src/) · [Integration tests](tests/) · [Protocol](src/protocol.rs) | `cargo test --locked --lib` |
| Chrome extension | [Extension source](extension/) · [Site exclusions](tests/site-policy.mjs) | `node --test tests/site-policy.mjs` |
| Desktop interface | [Shell development](browser/shell/README.md) | `bun install --frozen-lockfile && bun run test:shell` |

For a pull request, include a focused test and describe how you verified the change. See the [development guide](docs/development.md) for the Chromium build, iPhone app, packaging and additional checks.

## License

Original Squishy code is available under the [MIT License](LICENSE). Third-party code and artwork retain their own terms. See the [Chromium notices](browser/chromium/README.md#licensing), [browser icon credits](browser/shell/src/browser-icons/README.md) and [Public Suffix List](extension/public-suffixes.js).
