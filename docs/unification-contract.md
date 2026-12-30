# Executor Browse Unification Contract (v1)

The local protocol connects the Rust companion, Chromium client and Chrome extension. This document describes the v1 design. See the [development guide](development.md) for the current implementation.

## 1. Architecture

**One Rust `sq` daemon, three browser clients, zero private Chromium extension APIs.**

- The [Rust `sq` daemon](../src/daemon.rs) owns encrypted storage, multi-identity vaults, per-site bundle versioning and conflict storage, item-level bookmark and history sync, selective `iroh` peer pairing and transport, cooperative flush and handoff leases, headed and headless Chromium sessions, the CLI and MCP over stdio and HTTP.
- **Client A — [Executor Browse for Chrome](../extension/)** speaks the authenticated local protocol (`/v1/client/ws` + `/v1/*`) to local `sq`. It maps one Chrome profile to one `vault_id`.
- **Client B — [Executor Browse for desktop](../browser/chromium/)** keeps the Chromium hooks for StoragePartitions, Spaces, cookies, localStorage, IndexedDB, bidirectional bookmarks and history, and the 52 Executor silent-agent patches. Its host controller supervises the bundled Rust `sq` sidecar, connects [`squishy_sync`](../browser/chromium/src/chrome/browser/executor/squishy_sync/) to `/v1/client/ws` and forwards the shell’s `hosting.*` and `agentAccess.*` RPCs to `sq`. The sidecar replaces the embedded Effect-TS hub and its LAN/TLS modules (`host_peers`, `peer_tls`, `worker_transport`, `host_database`).
- **Client C — Executor Browse for iPhone** embeds the Rust daemon as a static library. Each vault instance gets a persistent WebKit store. See [the iPhone client](../browser/ios/README.md) for its supported collections.

## 2. Multi-Tenant Identity & Isolation Model

- **`vault_id`** is the canonical sync, isolation, and encryption boundary (e.g. `personal`, `work`, or migrated `default`).
- **Per-vault encryption at rest:**
  - Local master key stored in `<data_dir>/master.key` (`0600`) or injected via `SQ_MASTER_KEY` / OS Keychain.
  - Each vault has its own random 256-bit DEK (`AES-256-GCM`), wrapped by the master key in the `vaults` table.
  - Sensitive SQLite payloads (`sync_ops`, `site_bundles`, `site_conflicts`, `cookies`, `origin_storage`, `origin_opfs`) AND on-disk content blocks (`blocks/<vault_id>/<hash>`) are encrypted with that vault's DEK.
  - Deleting/forgetting a device or vault scrubs its `sync_ops`, tombstones, conflicts, and block files cleanly.
- **Selective device/peer scoping:**
  - `peer_vaults(peer_node_id, vault_id, granted_at, revoked_at)` controls which vaults sync to each paired peer.
  - Pairing tickets (`sq-pair:...`) carry authorized `vault_ids` (plus encrypted vault DEK transfer over the authenticated `iroh` pairing handshake).
  - Unselected vaults never leave the originating device.
- **Browser mappings:**
  - **Chrome / Arc / Helium:** `1 Chrome profile -> 1 vault_id` (explicit user choice on opt-in).
  - **Executor Browse:** Rebindable `contextId (StoragePartition) -> vault_id` mapping table (`context_bindings`), plus versioned `Space -> contextId` metadata (`space_metadata`) synced per profile/vault so Spaces and contexts never drift.
  - **Headless Chromium:** Isolated profile per vault (`<data_dir>/profiles/<vault_id>`).

## 3. Sync Semantics & Conflict Rules

### A. Per-Site Auth+Storage Bundles (Cookies + localStorage + IndexedDB + OPFS)
- **Unit of consistency:** `(vault_id, site_key)` where `site_key` is the normalized `eTLD+1` site (e.g. `github.com`). Cookies and origin storage belong to one auth session and **must never be item-merged across divergent devices**.
- **Versioning:** Monotonic `(epoch: u64, node_id: String)` with `parent_epoch: u64` and `parent_node_id: String`.
- **Cooperative flush-and-handoff (daemon-owned):**
  - `sq` tracks the active writer per `(vault_id, site_key)`.
  - When another connected peer/client activates `(vault_id, site_key)`, `sq` sends `FlushRequest { vaultId, siteKey, requestId }` to the current holder (2s timeout) so it flushes before handoff.
  - Clients only implement `flush` and `apply-bundle` — never bespoke P2P lease logic.
- **Offline / partition conflict handling (first-class, never silent hybrid merge):**
  - Offline devices are **never blocked** from browsing or writing locally; they increment `epoch` locally.
  - On reconnect, if two devices advanced from the same ancestor (`parent_epoch`, `parent_node_id`) with different `node_id`s:
    - Deterministic winner: higher `epoch`, tie-broken by lexicographic `node_id`.
    - The winner is applied whole. If both devices used the same base and their complete normalized bundles match, they adopt the winning stamp without a new conflict. Otherwise the losing bundle is stashed intact in encrypted `site_conflicts` storage and exposed via `/v1/conflicts`, CLI (`sq conflicts`), and UI for one-click restore or dismiss.

- **IndexedDB of desktop browsers (`native-idb`):** an origin's `nativeIndexedDb` manifest names the database's files by hash. The files go to and from the local `sq` over `/v1/blobs/*`. Between devices they travel as OPFS files of the same bundle, under the origin `https://<siteKey>:1`, which no page can have. Clients never see that origin.
  - A version applies once all its files are here. After a minute without progress it applies without that database, so the sign-in still arrives. The same holds for a site whose databases take more than 64 MiB as stored: they stay on their device.
  - A client never gets a database that this device has only in part. It keeps its own, and a database it offers does not replace one it has not seen.
  - A client that leaves out `nativeIndexedDb` for an origin says nothing about it. An empty database has a manifest without files.
  - Before `sq` sends a client another database, it asks with `FlushRequest` for what pages wrote since. A database the client has, or has moved on from, is not sent. A client that answers `flushed: false`, or not within 30 seconds, gets the version without that database and is asked again later: after 5 seconds, then twice as long each time, up to an hour.
  - `sq` remembers, also across restarts, which client got a version without its database. What that client writes to its own does not replace the saved one. Before it gets the saved one, its own is saved as a version beside the current one, so the conflict rule below applies. The `nodeId` of a version sent again for this ends in `:<mark>`. A client treats it as any other stamp and returns it in `baseNodeId`.
  - Only clients with `native-idb` and `flush` get databases, and none of a site that stays on this device.
  - A manifest takes at most 4 MiB as JSON and notes at most 32 earlier databases. `sq` refuses others, but takes a client's version without a manifest that is too large.
  - If two devices change a site at once and only one changed the database, that database is put back on top of the winning version, also if it is the site's first. An older conflict stays one until somebody restores it. Cookies and other storage still follow the winner. If both changed it, the losing version keeps its files in `site_conflicts`.

### B. Bidirectional Bookmarks & History
- Scoped per `vault_id`.
- Item-level HLC + tombstones (`bookmarks_items`, `history_items`, `item_tombstones`) so additions, edits, visits, and deletions merge cleanly offline across Chrome, Executor Browse, and headless without resurrecting deleted entries.
- Clients MUST apply echo guards so remote writes are not re-emitted as local mutations.

## 4. Unified Authenticated Local Protocol (`/v1/...`)

- **Transport:** Loopback only (`127.0.0.1` / `::1`, default port `7543`, configurable via `--port` / `SQ_PORT`).
- **Authentication:** Bearer token required on all `/v1/*` and `/mcp` endpoints (`Authorization: Bearer <token>` or `?token=<token>` on WebSocket upgrade).
  - Standalone `sq serve` generates `<data_dir>/local.token` (`0600`).
  - Sidecar mode (`sq serve --sidecar --control-token-file <path>` or `SQ_CONTROL_TOKEN`) uses the token supplied by Executor Browse.
  - Extension local pairing: `GET /v1/health` (unauthenticated, returns only `{ ok: true, protocolVersion: 1, authRequired: true }` — zero user data) + user-initiated token copy/paste or native-messaging/file handoff in extension setup.

### Client WebSocket: `GET /v1/client/ws`
Strictly versioned JSON envelopes with **additive-only** capabilities:

1. **Client → Daemon `Hello`:**
   ```json
   {
     "tag": "Hello",
     "protocolVersion": 1,
     "clientId": "native-macbook-1",
     "clientKind": "native",
     "deviceName": "Work laptop",
     "capabilities": ["site-bundles", "flush", "apply-bundle", "bookmarks", "history", "multi-vault", "native-idb", "executor-commands", "space-metadata"],
     "vaultBindings": [{ "contextId": "default", "vaultId": "personal" }]
   }
   ```
   - **Mandatory core capabilities:** `site-bundles`, `flush`, `apply-bundle`, `bookmarks`, `history`
   - **Closed additive capabilities:** `multi-vault`, `native-idb`, `opfs`, `opfs-ranges`, `tabs-sync`, `executor-commands`, `tab-commands`, `space-metadata`, `cookie-snapshots`, `session-cookie-preservation`

2. **Daemon → Client `Welcome`:**
   ```json
   {
     "tag": "Welcome",
     "protocolVersion": 1,
     "nodeId": "...",
     "deviceName": "...",
     "vaults": [{ "vaultId": "personal", "name": "Personal", "color": "#4f46e5", "instanceId": "..." }],
     "acceptedCapabilities": ["..."]
   }
   ```

   An optional `instanceId` in a Hello binding pins it to that local Identity. The value in Welcome and the vault listing stays stable across pairing and changes on deletion and recreation. A stale binding receives `vault_replaced`. Deleting a live binding sends `vault_deleted` and removes just that binding. A client with no remaining bindings disconnects.

3. **Core Sync & Command Messages (tagged JSON):**
   - `SiteBundlePush` (C→D): `{ tag, vaultId, siteKey, baseEpoch, baseNodeId, cookies, origins, opfsManifests }`
   - Upload changed files with consecutive binary `PUT /v1/opfs/chunk` requests. Include `vaultId`, `origin`, `path`, `offset`, `total`, `lastModified` and a unique per-upload `device` in the query. Offset zero starts or replaces an upload. A continuation with different metadata or an unexpected offset returns 409. Only a complete receipt supplies the `rootHash` for the bundle's file reference. Send one empty PUT for a zero-byte file.
   - An origin with streamed files carries a positive `opfsFileCount`, an empty `opfs` array and no `opfsComplete` flag. Require exactly that many distinct paths in `opfsManifests` for that origin. This keeps older readers from treating an empty inline list as an instruction to delete local files. An intentionally empty snapshot still uses `opfsComplete: true`.
   - With `opfs-ranges`, `GET /v1/opfs/file` accepts `vaultId`, `rootHash`, `offset` and `length` (1 to 1,048,576 bytes per request). Require 206, an exact `Content-Range` and the requested byte count. A range beyond EOF returns 416. The extension streams these ranges to an exclusive writer and keeps encrypted local chunks for rollback until the restore commits.
   - A client that negotiated `cookie-snapshots` may set `preserveOrigins: true` on `SiteBundlePush` when it cannot read the site's storage. Both `origins` and `opfsManifests` must be empty. The daemon replaces the cookie jar while retaining the current origins and files in the same transaction. Normal version and conflict rules apply.
   - A client that negotiated `session-cookie-preservation` may send `preserveSessionCookies` on `SiteBundlePush`. This optional array lists only session scopes missing after browser restart, excluding observed removals. Each entry is lowercase hex SHA-256 of the UTF-8 JSON string produced by `JSON.stringify([bareLowercaseDomain, path, name, partition, String(hostOnly)].join("\n"))`. The partition is empty for an unpartitioned cookie or `topLevelSite + ":" + String(Boolean(hasCrossSiteAncestor))`. The daemon carries matching session cookies forward only when the site's current stamp equals `(baseEpoch, baseNodeId)`. Pushed cookies take precedence. The field works with `preserveOrigins`. Omission or an empty list replaces the jar as before. Divergent versions follow normal conflict rules without borrowing session cookies. Clients defer partial snapshots if the daemon lacks this capability.
   - `SiteBundleApplied` (D→C): `{ tag, vaultId, siteKey, epoch, nodeId, conflictId? }`
   - `SiteBundleUpdate` (D→C): `{ tag, vaultId, siteKey, epoch, nodeId, cookies, origins, opfsManifests }`
   - `SiteConflictDetected` (D→C): `{ tag, conflictId, vaultId, siteKey, winnerEpoch, loserEpoch }`
   - `FlushRequest` (D→C) / `FlushAck` (C→D): `{ tag, requestId, vaultId, siteKey, flushed }`
   - `BookmarksDelta` (C→D) / `BookmarksSync` (D→C)
   - `HistoryDelta` (C→D) / `HistorySync` (D→C)
   - `SpaceMetadataUpdate` (C→D) / `SpaceMetadataSync` (D→C): `{ tag, version, spaces: [{ spaceId, contextId, vaultId, name, icon, color, updatedAt }] }`
   - `TabsSnapshot` (C→D): `{ tag, vaultId, tabs: [...] }`
     Each snapshot replaces the previous one for that browser and Identity. Keep the client ID across unlink, restart and relink. `GET /v1/tabs` and `sq tabs --synced` include the browser's connection status with each saved tab.
     - `live` means a tab-sync client with that ID is attached locally to this Identity.
     - `offline` means that local client paused, unlinked, closed or switched Identity.
     - `remote` identifies a snapshot forwarded by a paired computer. The browser on that computer might have closed since then.

     For offline and remote rows, `lastSeenAt` records the last tab snapshot for that Identity. `active` describes the tab at that point. Use `browser_list_tabs` to check current tabs.
   - `CommandRequest` (D→C) / `CommandResponse` (C→D): `{ tag, requestId, vaultId, contextId?, method, params }` / `{ tag, requestId, ok, result?, error? }`

### Shell & Host Control HTTP API (`/v1/hosting/*`, `/v1/agent-access/*`, `/v1/vaults/*`, `/v1/conflicts/*`)
Must match `browser/shell-protocol/src/protocol.ts` shapes so `browser/shell` keeps working cleanly:
- `GET /v1/hosting/status` → `HostingStatus` (`enabled`, `running`, `deviceId`, `localBackendRunning`, `mcpPort`, `crashes`, `transportReady`, `cookieEncryptionAvailable`, `pairingActive`, `pairingCodeId`, `pairingRevision`, `pairedDevices`, `connectedDevices`, plus `nodeId` & `irohOnline`)
- `POST /v1/hosting/enabled` (`{ enabled }`)
- `POST /v1/hosting/stop`
- `POST /v1/hosting/pair` (`{ vaultIds? }`) → `{ host: "iroh", code: "sq-pair:...", pairingCodeId }`
- `POST /v1/hosting/connect` (`{ host?, code }`) — accepts `sq-pair:...` iroh ticket
- `POST /v1/hosting/disconnect` (`{ pairingRevision }`)
- `POST /v1/hosting/restore` (`{ pairingRevision }`)
- `POST /v1/hosting/revoke` (`{ deviceId, pairingRevision }`)
- `GET /v1/agent-access/clients?offset=&activeOnly=` → `AgentAccess` (`clients`, `pending`, `total`, `offset`, `hasMore`)
- `POST /v1/agent-access/requests/:id/approve` / `deny`
- `POST /v1/agent-access/tokens` (`{ name, vaultIds? }`) → `{ clientId, name, token, createdAt, vaultIds }`
- `POST /v1/agent-access/clients/:id/revoke`
- `GET / POST / PATCH / DELETE /v1/vaults` (create/list/rename/bind/delete vaults + `context_bindings`)
- `GET /v1/conflicts`, `POST /v1/conflicts/:id/restore`, `POST /v1/conflicts/:id/dismiss`

Enable sync on the inviting device before requesting a code. Only call `hosting/connect` after the user chooses to join and sync with the other device. A successful join turns on sync persistently. A rejected or invalid ticket leaves the sync setting unchanged.

Omitting `vaultIds` when pairing shares all current Identities. An empty list is invalid. A fresh pairing replaces both peers’ prior grants. Connected peers exchange updates and commands only for the Identities both still share. While disconnected, the local grant list remains visible.

Restore and dismiss accept an optional `vaultId` in the query string or JSON body. It must match the conflict’s Identity. Conflicting selectors fail with HTTP 400. A second decision on the same conflict fails with HTTP 409.

## 5. Unified `sq` CLI & MCP Surface

### Scoped Agent Access
Every agent token in `agent_clients` stores `vault_ids` (default `["*"]` or explicit subset like `["work"]`). All CLI/MCP operations enforce `vault_id` authorization.

Rebinding a context requires access to its current and new Identities. Each MCP tool call checks the active grant, including calls later in the same batch. Deleting an Identity cancels outstanding requests and invitations that name it. Exchanged tokens keep their remaining explicit Identities. A wildcard grant covers future Identities too.

### Canonical MCP Tools (stdio `sq mcp` + Streamable HTTP `/mcp`)
1. `browser_status` — daemon, P2P, connected clients, vaults
2. `browser_contexts` (alias `browser_vaults`) — list/manage identities & Space bindings
3. `browser_devices` (alias `browser_peers`) — list paired/connected devices
4. `browser_open_tab` — `{ url, vault?, target? }` (`target`: `"auto" | "native" | "extension" | "headless" | <deviceId>`)
5. `browser_list_tabs` — `{ vault?, target? }`
6. `browser_close_tab` — `{ tabId, vault?, target? }`
7. `browser_snapshot` — `{ tabId?, vault?, target? }`
8. `browser_screenshot` — `{ tabId?, vault?, target? }`
9. `browser_eval` — `{ expression, tabId?, vault?, target? }`
10. `browser_action` — `{ action: "click"|"type"|"press"|"navigate"|"scroll", selector?, x?, y?, text?, enter?, key?, deltaX?, deltaY?, url?, tabId?, vault?, target? }`
11. `browser_fetch` — `{ url, method?, headers?, body?, vault?, target?, via? }` (`via`: `"auto" | "browser" | "daemon"`, default `"auto"`). `"daemon"` uses the daemon's synced cookie jar (returns HTTP 409 for device-bound/DBSC sites); `"browser"` runs the fetch inside the identity's headless Chromium so device-bound sessions refresh in place; `"auto"` routes locally device-bound sites through `"browser"`, routes unprotected sites whose session is protected on an online paired peer over iroh to that awake peer, and routes ordinary synced sites through `"daemon"`.
12. `browser_origins` — `{ vault?, query? }`
13. `browser_conflicts` — `{ vault?, action?: "list"|"restore"|"dismiss", conflictId? }`
14. `browser_request_login` — `{ url, reason?, vault?, target? }` (callable by scoped agent tokens without exposing any takeover token or live URL; starts a sign-in takeover on the target daemon and pushes a one-click sign-in prompt to connected paired devices over iroh).

Target `"auto"` routing order: attached live `native` Executor Browse → attached `extension` (if `tab-commands` supported) → awake paired peer that advertises the site as protected (when not locally protected and no local browser client is attached) → vault's headless Chromium (`<data_dir>/profiles/<vault_id>`). Passing `target: null` is rejected with HTTP 400. Passing `strict: true` forbids fallback and requires an explicit target (and `peerTarget` when targeting a paired device, rejecting invalid `peerTarget` values).

On the extension target, `browser_action` uses bundled DOM operations in the main frame and the tabs API for navigation. Clicks and key events are synthetic. A key press delivers keydown and keyup to page handlers. Browser shortcuts and default actions such as implicit form submission may require native or headless input. Navigation acknowledges the requested URL before the page finishes loading.

When a paired device targets the packaged Executor Browse app, tab commands require its native client for the requested Identity. While it reconnects, the caller receives an unavailable error and can retry. Standalone companions keep automatic routing. `browser_fetch` can use the synced cookie jar without opening a tab.

Paired commands return `target: "peer"` and `deviceId`. The `peerTarget` field identifies the route chosen by that device (`native`, `extension` or `headless`). Closing Chrome or pausing the extension can leave a standalone companion connected with only its headless browser available. Tab IDs belong to the browser that issued them. List tabs again when the route changes, or reconnect the original browser to use its tabs.

### Device-Bound Sessions (DBSC) & Takeover
- **Local protection store:** Device-bound sites are persisted per device in `<data_dir>/squishy-local-sites.json` (`0600` permissions, atomic writes, fail-closed on corruption). Protected sites never sync cookies out or accept remote cookie overwrites. Peers share only their protected `site_key` lists over iroh so an always-on host can route to an awake peer when it has no local session yet, or prompt for one-click sign-in when the peer is asleep.
- **CLI & agent-triggered remote sign-in:** `sq dbsc` / `sq dbsc sites` / `sq dbsc protect <site>` / `sq dbsc unprotect <site>` manage device-local DBSC state and report platform capability tier. `sq login <url>` (and `sq login --target <peer> <url>`) or the canonical `browser_request_login` tool starts an interactive takeover session on the host's Chromium profile using a fragment-scoped token (`#token`), first-frame WebSocket auth, `X-Takeover-Token` finish auth, and a whole-identity HTTP 423 lock while the human sign-in is active. Remote viewers connect to the local `/v1/remote-takeover/{id}` view and tunnel WebSocket frames and finish calls over the paired peer's authenticated iroh QUIC connection (never exposing the takeover token to agents or synced history/tabs). Sites whose cookies are created or updated in that profile during takeover (including SSO/IdP domains) are automatically protected on finish.

## 6. Chrome Extension Requirements (Full Sync + Store Readiness)

- **Zero traffic before consent:** Fresh install starts `consented: false`, `paused: true`. Zero HTTP/WS calls, zero cookie/bookmark/history reads until user explicitly opts in, binds a `vault_id` (Identity), and links local `sq`. `webRequest` is observe-only: its `onHeadersReceived` listener is registered at top level so MV3 wakes on the first event, but all signals are ignored and nothing is read or stored before consent.
- **Atomic non-destructive restore:** Snapshot existing local `localStorage`/IDB/OPFS before replacing; on any error/quota/lock/cancellation, restore the original snapshot, report failure in popup, never emit false success.
- **Zero-click automatic safe restore:** Incoming site bundles apply automatically with zero clicks once no open tab of the site has active typing, focused editable elements, uncommitted form edits, or recent user interaction. Busy tabs defer cleanly and apply automatically on the next safe navigation, tab switch, or periodic check without overwriting in-progress edits.
- **Device-bound (DBSC) session protection:** Observe-only `webRequest.onHeadersReceived` header detection (`Secure-Session-Registration`, `Secure-Session-Challenge`) records device-bound sites in a single profile-scoped encrypted record (`bound:profile`) created lazily on first protected site after consent. Protected sites' cookies never leave the device across unlink/relink or identity changes.
- **Real pause:** Closes WS immediately, cancels all pending/staged hydrations, disarms all DNR rules, blocks both directions across browser restarts.
- **Bidirectional bookmarks & history** with echo guards.
- **Store metadata:** Manifest description `<= 132` chars, bundled 128×128 icon, no hardcoded developer hostnames.
