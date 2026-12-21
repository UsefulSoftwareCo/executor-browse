# Contexts: one StoragePartition per `contextId`

The [context partition patch](../patches/context-partition.patch) is part of
the [Chromium build](../series). It lets tabs in one browser profile use
separate site storage. The [native sync client](../src/chrome/browser/executor/squishy_sync/)
binds a context to an Identity for sync with the local `sq` service.
See the [protocol](../../../docs/unification-contract.md) for the distinction
between a context ID and an Identity's vault ID.

## Model

- Chromium's default context uses the profile's default storage partition.
  Other contexts use a canonical lowercase UUID v4 as the `contextId`.
  - Each named context uses a persistent partition created with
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
- Tabs in one window can use different contexts. A window can also set a
  default context for new web tabs that have no explicit context.
- `IsValidContextId()` accepts only canonical lowercase UUID v4. Partition
  names are hashed into a directory, so a typo would otherwise create a new,
  empty identity without any error.

## Chromium integration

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

A [viewer process](../README.md#viewer-windows-macos) adds
`presentTab {targetId, contextId, title?, width?, height?}`: it shows a tab
of `contextId` in a window of its own and refuses any other tab.

`contextFetch` rules:

- Forbidden request headers fail the call: `HttpUtil::IsSafeHeader` plus
  User-Agent.
- CONNECT, TRACE and TRACK are refused, as is a body on GET or HEAD.
- Authorization is removed on a cross-origin redirect (`SetOnRedirectCallback`).
- Set-Cookie and Set-Cookie2 are stored in the partition, never returned.

Profile resolution: `profileDir` names a loaded profile. Without it, the
last used one is used. Nothing is force-loaded, and incognito and guest
profiles are refused.

## Boundaries and verification

A storage partition isolates site data within a profile. Profile-level
settings, permissions and extensions can still apply across contexts.
A context ID alone does not grant agent access. The companion checks
the Identity scope of each grant.

Use disposable profiles to test new tabs, popups, tab moves and session
restore. Check that cookies stay with their context after navigation,
that a new blank tab keeps its assigned partition, and that closing one
context leaves the others intact. Check sync separately with the
[native Identity scenarios](../tools/e2e-native-identity.mjs).
