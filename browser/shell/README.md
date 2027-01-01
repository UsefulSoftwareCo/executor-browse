# Executor Browse shell

This is the default TypeScript and Effect UI for one native Chromium window. Packaged Chromium loads the built shell from `squishy-shell://app/` without a shell server. Use `--malleable-shell=<url>` for a trusted development build. A regular browser can preview the same UI with iframe-backed panes.

## Run locally

Install dependencies from the repository root with `bun install --frozen-lockfile`, then run these commands here.

```sh
bun run typecheck
bun run build
bun run test
bun run start
```

Open `http://127.0.0.1:7535`. The Node server and Vite development proxy read `PORT` first, then the configured `shellPort`. Run `bun run dev` alongside the server to use Vite.

After building, run `node test/visual/verify-settings.mjs` with Playwright Chromium and WebKit installed to check keyboard navigation and layout stability. Run `bun run verify:toolbar` here for the full toolbar check. The check starts a temporary local server and opens pages in headless Chromium. It checks the toolbar, omnibox alignment, keyboard focus, sidebar, preference sync and Split Right at 1440×900. Smaller windows exercise pinned extensions, scrolling menus and Spotlight shortcuts. Dark and light screenshots go to `test/visual/`. Install Chromium with `bunx playwright-core@1.66.0 install chromium` if needed.

## Window and keyboard behavior

The sidebar groups vertical tabs and pinned favorites by Space. Drag a tab to reorder it or move it to another Space. Click the current Space at the bottom to rename or customize it, or right-click any other.

Tabs that agents open are listed under **Agents**, below your own tabs. The section shows only while there are any. Your tabs never move there: one an agent uses gets a small pointer on its icon. A tab opened from an agent's page is the agent's, unless you followed the link yourself. Each list keeps to itself when you drag, close or number tabs, and Ctrl+Tab reaches an agent's tab once you have opened it. Pin one to make it yours. A page that needs you, such as for a passkey, stands out, and its notice stays in view in a long list or a hidden sidebar.

The toolbar and overlays follow the system’s light or dark appearance automatically.

| Shortcut | Action                                                                |
| -------- | --------------------------------------------------------------------- |
| ⌘L       | Edit the address                                                      |
| ⌘K       | Search tabs, bookmarks, history, Spaces and browser commands          |
| ⌘⇧A      | Search tabs                                                           |
| ⌘⇧S      | Toggle the sidebar                                                    |
| ⌘⇧Y      | Toggle the bookmarks bar, which takes no space until a page is saved  |
| ⌘⇧C      | Copy the page URL                                                     |
| ⌘⇧R      | Reload without the cache                                              |
| ⌘⇧O      | Move the selected tab to a new native window when another tab remains |
| ⌘⌥I      | Open native DevTools                                                  |
| ⌃Tab     | Go back to the tab used before this one, or further back with ⌃ held  |
| ⌘⌥→      | Next tab in the sidebar, also Ctrl+PageDown (see below for macOS)     |

Ctrl+Tab stays in the current Space. Tabs nobody has looked at, such as pages an agent opened, come last. The host reports key presses but not releases, so during a walk the shell registers Ctrl itself and starts over at the next press. The page misses that one Ctrl key-down. The registration ends at that press, when the window loses focus, or five seconds after the last step (one minute on macOS).

On macOS the host reports ⌘⌥→ as Ctrl+Tab, and can do the same for ⌘⇧] and ⌃PageDown. They then follow recent use too. Elsewhere they follow the sidebar.

Layer 0 supplies an `activePane` with toolbar and sidebar insets. Chromium switches and resizes the active page directly. Split Right displays two explicit panes with a draggable divider. Splitting the active tab duplicates it. Closing either side or choosing Exit Split returns to the active pane.

Layer 2 loads the same entry at `/?layer=overlay`. It handles the address editor, menus, Spotlight, dialogs and notifications. The layers communicate on a window-specific BroadcastChannel. Native windows on HTTP or HTTPS development origins share a reload stream at `/api/shell-reload` and defer updates during prompts.

## Preferences and Spaces

Chromium restores windows, tabs, history and browser contexts. The shell persists only sidebar preferences, bookmarks bar mode, extension pins, Space metadata and the selected Space. Existing workspaces retain their theme field for compatibility. The shell ignores its value. Each restored window follows its own active tab. Native windows read and write the profile through `shellStorage.*` and `spaces.*`. Chromium broadcasts `ShellPrefsChanged` and `SpacesChanged` across windows. Incognito stays in the default Space and bypasses preference storage.

Browser preview and older hosts without `shellStorage.*` mirror preferences in `localStorage` and listen for storage events. The Node server exposes `GET` and `PUT /api/workspace`. Set `SHELL_DATA_DIR` for atomic writes to `preferences.json`. Without a data directory the server keeps preferences in memory.

For optional Space sync in that preview server, set `MALLEABLE_BROWSER_URL` and `MALLEABLE_BROWSER_TOKEN` on the server. Otherwise Node uses the configured sync URL and token when available. The same-origin `/api/spaces` endpoint exchanges context metadata with the browser hub. Credentials stay on the server.

## Import from another browser

Choose **Import from another browser** on a new tab or in Executor Browse Settings. The bundled UI lists local profiles and shows the categories it can read. Pick a profile, check the counts, and select what to bring over. Close the source browser and retry failed categories if its files are busy.

Available categories start checked. Clear **Cookies & signed-in sessions** if you want to sign in again in Executor Browse. Your computer may ask for permission to copy sessions. If you leave **Extensions** checked, Executor Browse starts installing supported extensions from the Chrome Web Store when you import. Use the password manager for password imports and Chromium settings for bookmark HTML.

Bookmarks keep their folders. History feeds the address bar and recent sites. Supported Chromium tabs open in the background in separate Spaces, including Arc sidebar groups. The limits are 250,000 recent history URLs, 200,000 bookmarks, 100,000 cookies, 500 tabs including pinned tabs, 1,000 addresses and 1,000 extensions. Availability varies by browser and operating system.

Keep the window open for the import report. If you quit during a large history import, Executor Browse may finish saving visits in the background. Reopening on Linux can take a few seconds while those writes finish. If you missed the report, repeat the history import to see it. Executor Browse skips visits it already imported.

## Executor Browse Settings

Open **Executor Browse Settings** from the More menu or search for it with ⌘K. **Browser Settings** opens Chromium’s own settings.

- **Agents** has a prompt to copy into your agent. If no request appears, choose **Check requests**. Clients that need a token can use **Set up manually** and **Manage**.
- Review the client name, request ID and Identities before approving. Agents can control tabs and use signed-in accounts. Admin access includes all current and future Identities. To revoke a grant, open **Agents → Manage**. Save a new token privately before leaving this panel.
- In **Sync**, turn on sync to create a single-use pairing code. Choose the Identities to share. On the second device, choose **Enter pairing code**, paste the code or drop its QR image, then choose **Connect and sync**. Devices keep their copies after you disconnect. Revoke agent access separately.
- **Identities** controls which Spaces share sign-ins and site data.
- In **Advanced**, choose whether Ctrl+Tab follows recent use or the sidebar, and whether new tabs show the setup shortcuts. You can also apply an absolute path to a trusted built UI directory or choose **Recover Stock UI** to clear the override.

The browser preview simulates these controls in memory. The native shell sends the commands through Chromium’s bridge.

## Deployment

Run `bun run build` here, then serve `dist/` with `bun run start`. The server needs Node 24. For Workers, bind the built `dist/` as `ASSETS`, construct `makeShell(env)` at module scope and export its fetch handler. Protect access to the shell origin when using a remote browser.
