# Contexts: one StoragePartition per `contextId`

Status: `patches/executor/context-partition.patch` is in `patches/series`. It
has **not been compiled into a browser or run**. Every translation unit it
touches passes `clang -fsyntax-only -Werror` against the prebuilt Linux tree
on `Linux build host` (see "Verification"). That includes the macOS-only
`views/executor` files, checked with Linux flags. The agent-server and `eb`
sides are built and tested. Line numbers below are from Chromium
156.0.8078.47 with `main`'s series applied.

Background and the alternatives that were rejected: [agent-identities.md](agent-identities.md).
Design decision: there is no separate "shared" browser, no profile per
identity, and no sync daemon. The Malleable vault (`apps/vault`, reached via
`*.localhost` and the gateway) holds labels, sealed jars and passkeys. The
browser holds live partitions.

## Model

- A **context** is one identity: `personal`, `work`, or `claude-1`..`claude-10`.
  - Its id is an opaque lowercase UUID v4 `contextId` minted by the vault.
    The label lives in the vault only.
  - Each context is one persistent StoragePartition of the profile:
    `StoragePartitionConfig::Create(profile, "executor-context", contextId, /*in_memory=*/false)`.
  - The partition holds its own cookies, localStorage, IndexedDB, Cache
    Storage, service workers and HTTP cache. Its data lives in
    `<profile>/Storage/ext/executor-context/<hex(sha256(contextId))[0:12]>/`
    (`storage_partition_impl_map.cc` `GetStoragePartitionPath()`).
- A **tab** is pinned to a context for life with
  `SiteInstance::CreateForFixedStoragePartition()`.
  - Content then keeps the partition across navigations and BrowsingInstance
    swaps (`NavigationRequest::GetUrlInfo`,
    `RenderFrameHostManager::ConvertToSiteInstance`).
  - Child frames, fenced frames and workers inherit it. Service workers use
    `SiteInstanceImpl::CreateForServiceWorker`, which is always fixed.
- **Arc-style spaces:** many contexts in one window, chosen per tab.
- **Helium-style windows:** a window has a default context, which new web
  tabs without a context of their own take.
- Both are scripting-level choices over the same primitive. The patch adds
  no browser UI for them.
- `IsValidContextId()` accepts only canonical lowercase UUID v4. Partition
  names are hashed into a directory, so a typo would otherwise create a new,
  empty identity without any error.

## Chromium patch (`patches/executor/context-partition.patch`)

The `//chrome/browser/executor:context_partition` leaf contains:

- `IsValidContextId` and `ContextPartitionConfig`;
- `GetContextStoragePartition`;
- `GetContextIdFor{Config,SiteInstance,WebContents}`;
- `CreateSiteInstanceForContext`;
- `InheritsContextForUrl` (http, https, about:blank, data and blob; browser
  UI stays in the default partition);
- the window-default registry: `Set/GetWindowDefaultContextId` and
  `RetainWindowDefaultContextIds`;
- `ContextPartitionsRelativeDir` and `IsContextPartitionRelativePath`.

Gaps in content and chrome that the patch closes:

| Path                                                     | Without the patch                                                                                                      | Fix                                                                                                                                        |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `window.open(…, 'noopener')`, `target=_blank`            | `WebContentsImpl::CreateNewWindow` gives a non-guest suppressed opener `SiteInstance::Create()`, the default partition | If the source `IsFixedStoragePartition()`, use `CreateForFixedStoragePartition(…, partition_config)`, as the guest branch does             |
| Pre-created prerender tab for a new-tab navigation       | Built from the browser context only, so it lands in the default partition                                              | Skipped for a fixed-partition source                                                                                                       |
| Speculation-rules or omnibox prerender in a context tab  | `PrerenderHost` SiteInstance is in the default partition                                                               | `CreateAndStartHost` rejects with `kPreloadingUnsupportedByWebContents` (prefetch already refuses non-default partitions)                  |
| Middle-click, "Open link in new tab"                     | `tab_util::GetSiteInstanceForNewTab`, the default partition                                                            | Inherit from `params.source_site_instance` for web URLs, or use `NavigateParams::executor_context_id`                                      |
| Typed URL or bookmark into a new tab of a context window | Default partition                                                                                                      | The window's default context (`GetWindowDefaultContextId`)                                                                                 |
| `clients.openWindow()`                                   | `ChromeContentBrowserClient::OpenURL` ignores the worker's partition                                                   | `executor_context_id` taken from the worker's SiteInstance                                                                                 |
| Tab discard (desktop)                                    | `FinishDiscard` builds new contents in the default partition                                                           | Same context                                                                                                                               |
| Session restore, Recently Closed                         | `CreateRestoredTab` uses the default partition                                                                         | `executor_context_id` in tab `extra_data`, written incrementally and on rebuild; restored fixed. An invalid saved id is logged and ignored |
| Storage GC                                               | `GarbageCollectStoragePartitions` deletes every unlisted `Storage/ext/*`, **including every context**                  | `Storage/ext/executor-context` is allowlisted                                                                                              |
| Session cookies across restarts                          | Non-main partitions do not persist them                                                                                | Context partitions are treated like the main partition                                                                                     |

These already keep the partition without changes: opener popups, duplicate
tab, in-place discard, and moving or dragging a tab.

Blank tabs: `CreateForFixedStoragePartition()` with `about:blank` or an empty
URL (`createTab {contextId}` at `about:blank`, the noopener window above)
leaves the `SiteInstance` without a site, and content gave an unassigned
`SiteInstance` `SiteInfo(browser_context)`, the default partition. Its process
and every later navigation (they take a fixed `SiteInstance`'s partition from
it) landed in the default partition, and a noopener popup from such a tab
failed `CHECK(!partition_config.is_default())`. Now a fixed-partition
`BrowsingInstance` records its partition at its first `SiteInstance`, and an
unassigned `SiteInstance` in it reports that partition
(`SiteInfo::CreateForUnassignedFixedStoragePartition()`).

### `Executor` CDP domain ("contexts" feature, protocol 1.4)

| Command / field                                                        |                                                                                                                                                                                                                                                                                                       |
| ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `createTab {contextId?, newWindow?}`                                   | Pins the tab. Web URLs only; an invalid id is rejected as `InvalidParams`. A `windowId` with no `contextId` uses the window's default. `newWindow` with a `contextId` creates a context window. `newWindow` together with `windowId` is an error.                                                     |
| `Tab.contextId`, `TabWindow.defaultContextId`                          | Reported in `getTabModel`.                                                                                                                                                                                                                                                                            |
| `setWindowContext {windowId, contextId?}`                              | Sets or clears a window's default context and prunes the entries of closed windows.                                                                                                                                                                                                                   |
| `getContextCookies {contextId, urls?, profileDir?}`                    | Through the partition's browser-process `CookieManager`, HttpOnly included. `urls` filters by domain, path and Secure. Partitioned (CHIPS) cookies are listed and flagged.                                                                                                                            |
| `setContextCookies {contextId, cookies, profileDir?}`                  | Every cookie is validated before any is written (`network_handler.cc` `MakeCookieFromProtocolValues` rules). Uses all-inclusive SameSite and HttpOnly options.                                                                                                                                        |
| `deleteContextCookies {contextId, name, domain, path?, profileDir?}`   | Deletes exact (name, domain, path) matches and returns the count.                                                                                                                                                                                                                                     |
| `contextFetch {contextId, url, method?, headers?, body?, profileDir?}` | Sent with `SimpleURLLoader` on the partition's `GetURLLoaderFactoryForBrowserProcess()`. Uses `credentials_mode=kInclude`, `site_for_cookies` and `request_initiator` set to the URL's own origin (a top-level same-site request), 60 s timeout and a 16 MiB body cap. See the rules below the table. |

`contextFetch` rules:

- Forbidden request headers fail the call: `HttpUtil::IsSafeHeader` plus
  User-Agent.
- CONNECT, TRACE and TRACK are refused, as is a body on GET or HEAD.
- Authorization is removed on a cross-origin redirect (`SetOnRedirectCallback`).
- Set-Cookie and Set-Cookie2 are stored in the partition, never returned.

Profile resolution: `profileDir` names a loaded profile. Without it, the
last used one is used. Nothing is force-loaded, and incognito and guest
profiles are refused.

## Agent server

- `openTab(url, {contextId})` takes an id or a vault label. With a context,
  the runtime calls `Executor.createTab{contextId}` directly; Playwright's
  `newPage()` cannot name one. The proxy then adopts the target, as it
  adopts the browser's agent popups.
- `browser.contexts()` returns the vault's contexts plus any context seen
  on an open tab, as `{id, label, agentFetchAllowed, openTabs}`.
- `browser.fetch(context, request)` and the `context_fetch` MCP tool
  (`src/contexts/contexts.ts`) work the same way. There is no fallback
  between the two paths:
  - **`via: "browser"`** (default) uses `Executor.contextFetch`. The server
    also drops Set-Cookie defensively.
  - **`via: "vault"`** (alias `"base"`) is sent by the server with the vault's
    sealed jar:
    - It requires `agentFetchAllowed === true`.
    - Loopback and private addresses are refused unless
      `allowPrivateNetwork`. The address check runs in the socket's DNS
      `lookup` and on IP literals, so DNS rebinding is covered.
    - Redirects are followed by hand, at most 20. Authorization is dropped
      across origins, and 303 (and 301/302 after a POST) becomes a GET.
    - Response cookies are written back with the jar's revision. On a 409
      the server re-reads the jar and re-applies its changes, up to 4
      attempts. A refused write is reported as `jar.status: "refused"` and
      the response is still returned.
- Jar rules (`src/contexts/cookie-jar.ts`). A vault cookie is
  `{domain, name, value}`, with no path, Secure or host-only flag, so:
  - every cookie is treated as Secure: sent over https, or http on loopback;
  - cookies are sent to their domain and its subdomains;
  - `Set-Cookie` is stored under the response's own host, and `Domain`
    never widens a cookie. There is no public suffix list, so `Domain=co.uk`
    could not be refused safely.
- Both paths refuse the same request headers: the fetch spec's forbidden
  list plus User-Agent, `Sec-*` and `Proxy-*`.
- The vault client (`src/vault/vault-client.ts`) is opt-in with
  `MALLEABLE_VAULT_URL` and `MALLEABLE_VAULT_TOKEN`:
  - without them it is disabled, and stock Malleable browser is unchanged;
  - the URL must be HTTPS outside loopback;
  - the Bearer token is never sent across a redirect.
  - Calls: `GET /v1/status`, `GET /v1/contexts`, `GET/PUT /v1/contexts/:id/jar`,
    `GET /v1/contexts/:id/passkeys` and `POST …/passkeys/{create,get}`.
    Passkey calls forward the WebAuthn request verbatim.
- `eb open <url> --context <id|label>`. A UUID-shaped value must be the
  canonical lowercase v4 and is checked locally. Anything else is passed to
  the server as a label.

## Verification

Done (2026-12-13, `Linux build host`):

1. **Patch applies with zero fuzz, zero offsets and zero rejects**
   (`patch -F0 --dry-run`). The target is copies of the 27 touched files from
   `shared-chromium/build/src`.
   - Those copies were first proved to equal (Chromium + Helium) plus
     `main`'s `executor/*` series: every series patch touching them was
     reverse-applied at `-F0`, then forward-applied, and the result was
     byte-identical.
   - Script: the Helium-era `executor/tools/dry-run-patch.sh`. On the vanilla
     stack, `tools/apply-and-verify.sh <vanilla src> --dry-run` applies every
     patch at `-F0`.
2. **Syntax check of every touched TU** against
   `shared-chromium/build/native/out/Shared`, a full Linux Chromium 156 build
   with the shared opt-ins:
   - The patch was applied to copies of the native files (offsets only).
   - The `Executor` protocol was regenerated with `concatenate_protocols.py`
     and `code_generator.py` into `/tmp`.
   - Each object's own ninja command was run with `-fsyntax-only` and the
     overlay first on the include path. Nothing in the tree was written.
   - 11 Linux TUs pass. The macOS-only `views/executor` files
     (`context_network.cc`, `executor_handler_contexts.cc`, `agent_tabs.cc`,
     `tab_model.cc`, `executor_handler.cc`) and `context_partition.cc` pass
     with `-Werror` under Linux flags.
3. Agent server and `eb`: typecheck plus vitest (`test/contexts.test.ts`,
   `test/contexts-browser.test.ts`, `test/config.test.ts`,
   `cli/test/contexts.test.ts`, `cli/test/units.test.ts`).
4. **Blank context tabs** (2026-12-14, `Linux build host`): the `content/browser`
   part was built into the Linux `chrome` (`malleable-chromium-linux`,
   incremental ninja, no warnings) and run headless. The `Executor` domain is
   macOS-only, so a temporary, uncommitted hook in `Target.createTarget` set
   `NavigateParams::executor_context_id` and logged
   `GetContextIdForWebContents()`, the main frame's `SiteInstance` and its
   process's partition. A tab created at `about:blank` in a new context
   reports that context at once, then keeps it after navigating to
   `http://127.0.0.1:<port>` and to `http://localhost:<port>`. Their cookies
   are in the context only (not in `Storage.getCookies` of the default
   partition, not in a second context). A noopener popup from the tab
   (`CreateForFixedStoragePartition(…, GURL(), …)`) shares the context's
   cookies. A plain tab stays in the default partition. Without the fix, the
   same run reports `default` throughout and the noopener popup aborts the
   browser with `CHECK(!partition_config.is_default())`.

Not done, needed before shipping:

- A real build. `views/executor` is macOS-only, so link and run on the
  build Mac: `he build`, or the incremental `eb-ninja`. Then run
  `ExecutorContextPartitionBrowserTest`. A Linux `chrome` target in
  `native/out/Shared` would only cover the content and chrome changes.
- Browser tests, all still to be written:
  - isolation of `document.cookie`, an HttpOnly cookie, localStorage,
    IndexedDB and Cache Storage across two contexts and the default;
  - middle-click and noopener inheritance, while `chrome://` and Ctrl+T do
    not inherit;
  - `clients.openWindow()`;
  - `PRE_`/restore and Recently Closed;
  - discard;
  - GC;
  - session cookies;
  - `PathLayout` (pins `ContextPartitionsRelativeDir()` to
    `StoragePartition::GetPath()`);
  - `contextFetch` sending SameSite=Strict cookies (**UNVERIFIED**:
    automatic IsolationInfo plus these request fields);
  - `context_partition_unittest.cc` for the id rules.

## Risks and open questions

- **Not built.** The gn `check` include rules and the linking of the new
  `views/executor` deps (`//services/network/public/cpp`, `//services/network/public/mojom`,
  `//net/traffic_annotation`) are untested.
- `executor_context_fetch` is not in
  `tools/traffic_annotation/summary/annotations.xml`. That matters only to
  the auditor, not to the build.
- WebUI and extension pages typed into a context tab would run in the
  context's partition (the fixed partition wins). **UNVERIFIED** whether
  that breaks them.
- Ctrl+T opens the NTP (`chrome://newtab`) in the default partition, so the
  next typed URL stays there, even in a context window. A new-tab context
  picker is UI work for later.
- Window defaults are not persisted: restored tabs keep their own
  contexts, but a restored window has no default.
- Per-profile state stays shared across contexts: permissions, history,
  passwords, autofill, bookmarks and extensions. A permission granted in
  one context applies to the same origin in all of them.
- `sessionStorage` of context tabs is not restored, as upstream behaves for
  non-default partitions.
- More renderer processes: process locks include the partition.
- The vault jar contract (`apps/vault`, in progress) holds only
  `{domain, name, value}`, and its current schema accepts only a few
  preference cookie names. Session cookies written back are refused until
  the vault stores real cookies; `browser.fetch` then reports
  `jar.status: "refused"`.
