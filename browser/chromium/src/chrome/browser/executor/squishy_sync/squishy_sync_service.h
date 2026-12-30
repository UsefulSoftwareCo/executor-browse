// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_EXECUTOR_SQUISHY_SYNC_SQUISHY_SYNC_SERVICE_H_
#define CHROME_BROWSER_EXECUTOR_SQUISHY_SYNC_SQUISHY_SYNC_SERVICE_H_

#include <cstdint>
#include <map>
#include <memory>
#include <optional>
#include <set>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "base/callback_list.h"
#include "base/functional/callback.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/scoped_observation.h"
#include "base/task/cancelable_task_tracker.h"
#include "base/threading/sequence_bound.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "base/values.h"
#include "chrome/browser/executor/squishy_sync/context_storage.h"
#include "chrome/browser/executor/squishy_sync/indexeddb_sync.h"
#include "chrome/browser/executor/squishy_sync/protocol.h"
#include "chrome/browser/executor/squishy_sync/sync_socket.h"
#include "chrome/browser/ui/browser_tab_strip_tracker.h"
#include "chrome/browser/ui/browser_tab_strip_tracker_delegate.h"
#include "chrome/browser/ui/tabs/tab_strip_model_observer.h"
#include "components/bookmarks/browser/base_bookmark_model_observer.h"
#include "components/history/core/browser/history_service_observer.h"
#include "components/keyed_service/core/keyed_service.h"
#include "net/cookies/canonical_cookie.h"
#include "url/gurl.h"

class Profile;

namespace bookmarks {
class BookmarkModel;
}  // namespace bookmarks

namespace content {
class NavigationEntry;
class NavigationHandle;
class RenderFrameHost;
class WebContents;
}  // namespace content

namespace history {
class HistoryService;
}  // namespace history

namespace squishy_sync {

class SyncStateFile;

// How this device was started: commands can target interactive or headless
// browsers.
enum class DeviceRole { kInteractive, kHeadless };

// `raw` with every character outside [A-Za-z0-9._:@-] replaced by '-', cut
// to 128.
std::string SanitizeDeviceId(std::string_view raw);

struct SyncConfig {
  SyncConfig();
  SyncConfig(const SyncConfig&);
  SyncConfig& operator=(const SyncConfig&);
  ~SyncConfig();

  // ws(s)://host:port/v1/client/ws (v1::ClientSocketUrl()).
  GURL url;
  std::string token;
  std::string device_id;
  DeviceRole role = DeviceRole::kInteractive;

  // From --malleable-sync-url and friends; nullopt when sync is off or the
  // URL is unusable (logged).
  static std::optional<SyncConfig> FromCommandLine();

  // Fills in the sync switches the command line lacks from the browser
  // config file (malleable_config::Get()), and keeps the token of its
  // syncTokenFile if its syncUrl is the one used. Blocks: called before the
  // browser's threads start.
  static void ApplyConfigFile();
};

// The Squishy Browser native client of one regular profile: one WebSocket to
// the local `sq` daemon's GET /v1/client/ws (protocol v1, protocol.h).
//
//  - Each StoragePartition (contextId) is bound to a vault. Cookies,
//    localStorage and IndexedDB of a context are grouped per
//    (vaultId, eTLD+1 siteKey) into one site bundle: SiteBundlePush when
//    local state changes, SiteBundleUpdate applied whole (never item-merged)
//    with an echo guard, FlushRequest answered with a push and a FlushAck.
//    Conflicts are the daemon's: it stashes the loser of a divergent push.
//  - IndexedDB stays native (indexeddb_sync.h): content-addressed snapshots
//    of the bucket files, carried in the bundle as `nativeIndexedDb`
//    manifests, blobs over the daemon's /v1/blobs.
//  - History and bookmarks sync as items (HistoryDelta / HistorySync,
//    BookmarksDelta / BookmarksSync; protocol.h), both ways, with echo
//    guards. Chromium's history is one per profile, so each visit is
//    attributed to the Space of the tab that made it (its commit timestamp
//    is the visit's time) and goes only to that Space's vault; a visit no
//    tab accounts for, or of an unbound Space, goes nowhere. Each vault
//    keeps its own pending changes, cursor and the URLs it shares with this
//    browser, which scope deletions. Bookmarks are one tree per profile and
//    follow the vault bound to the default context.
//  - Space metadata (SpaceMetadataUpdate / SpaceMetadataSync) carries each
//    Space's context and vault, so Spaces and contexts never drift.
//  - CommandRequests run through sync_commands.h (no
//    --remote-debugging-port) and answer with CommandResponse.
//
// Versions persist in <profile>/malleable-sync-state.json. UI thread only.
class SquishySyncService : public KeyedService,
                             public SyncSocket::Delegate,
                             public IndexedDbSync::Delegate,
                             public BrowserTabStripTrackerDelegate,
                             public TabStripModelObserver,
                             public history::HistoryServiceObserver,
                             public bookmarks::BaseBookmarkModelObserver {
 public:
  SquishySyncService(Profile* profile,
                       SyncConfig config,
                       history::HistoryService* history,
                       bookmarks::BookmarkModel* bookmarks);
  SquishySyncService(const SquishySyncService&) = delete;
  SquishySyncService& operator=(const SquishySyncService&) = delete;
  ~SquishySyncService() override;

  base::CallbackListSubscription ObserveAgentAccess(
      base::RepeatingClosure callback);
  void PublishSpace(const base::DictValue& space,
                    const std::string& mutation_id);
  void BindContext(const std::string& context_id,
                   const std::string& vault_id,
                   const std::string& instance_id);

  // KeyedService:
  void Shutdown() override;

  // SyncSocket::Delegate:
  void OnSocketOpen() override;
  void OnSocketMessage(std::string message) override;
  void OnSocketClosed(const std::string& reason) override;

  // IndexedDbSync::Delegate:
  bool SendIndexedDbMessage(const std::string& tag,
                            base::DictValue message) override;
  bool IsSyncReady() const override;
  bool PrepareIndexedDbUpload(const IndexedDbSync::OriginKey& key) override;
  bool CanApplyIndexedDb(const IndexedDbSync::OriginKey& key) override;
  void OnIndexedDbStateChanged() override;

  // BrowserTabStripTrackerDelegate:
  bool ShouldTrackBrowser(BrowserWindowInterface* browser) override;

  // TabStripModelObserver:
  void OnTabStripModelChanged(
      TabStripModel* tab_strip_model,
      const TabStripModelChange& change,
      const TabStripSelectionChange& selection) override;

  // history::HistoryServiceObserver:
  void OnURLVisited(history::HistoryService* history_service,
                    const history::VisitedURLInfo& visited_url_info) override;
  void OnHistoryDeletions(history::HistoryService* history_service,
                          const history::DeletionInfo& deletion_info) override;
  void HistoryServiceBeingDeleted(
      history::HistoryService* history_service) override;

  // bookmarks::BaseBookmarkModelObserver:
  void BookmarkModelChanged() override;
  // A favicon is no part of an item, and no edit to date one by.
  void BookmarkNodeFaviconChanged(
      const bookmarks::BookmarkNode* node) override {}
  void BookmarkModelLoaded(bool ids_reassigned) override;
  void BookmarkModelBeingDeleted() override;

 private:
  class CookieWatcher;
  class StorageWatcher;
  class TabOrigin;

  // (contextId, siteKey): one bundle of one partition.
  using SiteId = std::pair<std::string, std::string>;
  // (contextId, serialized origin).
  using OriginKey = std::pair<std::string, std::string>;

  struct ApplyOutcome;

  struct SiteState {
    explicit SiteState(SquishySyncService* service);
    ~SiteState();

    // The daemon's version this partition's state is based on (persisted).
    int64_t epoch = 0;
    std::string node_id;
    // BundleFingerprint() of the state as last applied here or accepted from
    // here (persisted): a read that matches it is no local change.
    std::string fingerprint;
    v1::SessionCookieScopes sessions;
    bool needs_session_scopes = false;
    // Origins of the site this partition has data for (persisted).
    std::set<std::string> origins;
    // Fields other clients wrote that this one keeps unchanged, per origin,
    // and their OPFS manifests (persisted).
    std::map<std::string, base::DictValue> passthrough;
    base::ListValue opfs_manifests;
    // The newest native IndexedDB manifest per origin (persisted).
    std::map<std::string, base::DictValue> native_idb;

    // Local to the storage partition, independent of its current vault.
    bool device_bound = false;
    // The person keeps the site here (persisted), so a release is noticed even
    // if it came while this browser was closed.
    bool kept = false;
    bool dirty = false;
    base::OneShotTimer push_timer;
    // A push is on its way: its fingerprint and the IndexedDB origins whose
    // manifests it carries, until SiteBundleApplied.
    std::optional<std::string> pushing;
    std::set<std::string> idb_in_flight;
    // An update is being written to the stores.
    std::shared_ptr<ApplyOutcome> applying;
    // A failed apply stays queued. Don't push partial state during backoff
    // or after exhausting retries, until the daemon replays or supersedes it.
    int apply_retries = 0;
    base::OneShotTimer apply_retry_timer;
    // The newest update that arrived during a push or apply, or a retry.
    std::optional<v1::SiteBundle> queued_update;
    // FlushRequests answered once the next push is sent.
    std::vector<std::string> flush_requests;
    // Incremented by every local edit: a read only proves what it saw.
    uint64_t generation = 0;
    // Reads and applies must finish on the binding that started them.
    base::WeakPtrFactory<SquishySyncService> callbacks;
  };

  // A local history change not yet acknowledged by the daemon.
  struct HistoryChange {
    // A visit, or when `deleted` the URL and when it was deleted.
    v1::HistoryItem item;
    bool deleted = false;
    // When this browser made the change (milliseconds, persisted).
    int64_t hlc = 0;
    // Bumped by every change: an Ack confirms only what it was sent.
    uint64_t seq = 0;
    bool in_flight = false;
    // A new visit waits this long for its page title.
    base::TimeTicks hold_until;
  };

  struct VaultHistory {
    VaultHistory();
    VaultHistory(VaultHistory&&);
    VaultHistory& operator=(VaultHistory&&);
    ~VaultHistory();
    // By URL (persisted).
    std::map<std::string, HistoryChange> pending;
    // The URLs this browser shared with the vault, sent or received, and the
    // visits it counted there (persisted). A local deletion of a URL goes
    // only to the vaults that know it.
    std::map<std::string, int64_t> known;
  };

  // The Space a visit came from, keyed by its NavigationEntry timestamp:
  // HistoryTabHelper records the visit with exactly that time.
  struct VisitSource {
    VisitSource();
    VisitSource(const VisitSource&);
    VisitSource& operator=(const VisitSource&);
    ~VisitSource();
    // Empty when no Space accounts for it, or two Spaces claim the time.
    std::string context_id;
    // The URLs the visit records (the redirect chain and the shown URL).
    std::set<std::string> urls;
    // The URL the tab shows: the one the page title belongs to.
    std::string url;
    std::string title;
    int title_updates = 0;
    // The vault OnURLVisited() routed the visit to.
    std::optional<std::string> vault_id;
    base::TimeTicks expires;
  };

  // A HistoryDelta or BookmarksDelta waiting for its Ack.
  struct InFlight {
    InFlight();
    InFlight(InFlight&&);
    InFlight& operator=(InFlight&&);
    ~InFlight();
    std::string vault_id;
    // URL -> HistoryChange::seq.
    std::vector<std::pair<std::string, uint64_t>> history;
    // Item id -> BookmarkDigest(), or nullopt for a deletion.
    std::map<std::string, std::optional<std::string>> bookmarks;
  };

  // State file.
  void OnStateLoaded(std::optional<base::DictValue> state);
  void OnClosingAllBrowsers(bool closing);
  void ScheduleStateWrite(bool immediate = false);
  void WriteState();
  // History and bookmark state, sealed: it holds URLs.
  void LoadItemState(const base::DictValue& sealed);
  void SaveItemState(base::DictValue& sealed) const;

  // Connection.
  void Connect();
  void Reconnect();
  void ScheduleReconnect();
  void Send(base::DictValue message);
  void SendHello();
  std::vector<v1::VaultBinding> Bindings() const;
  // The vault of a context, or nullopt when it is not synced.
  std::optional<std::string> VaultOf(std::string_view context_id) const;
  std::vector<std::string> ContextsOf(std::string_view vault_id) const;
  void ResetBinding(const std::string& context_id);

  // Daemon messages.
  void HandleMessage(const base::DictValue& message);
  void OnWelcome(const base::DictValue& message);
  void OnSiteBundleUpdate(const base::DictValue& message);
  void OnSiteBundleApplied(const base::DictValue& message);
  void OnFlushRequest(const base::DictValue& message);
  void OnSpaceMetadataSync(const base::DictValue& message);
  void OnCommandRequest(const base::DictValue& message);
  void ReplyCommand(std::string request_id,
                    base::expected<base::Value, std::string> result);

  // Site bundles.
  SiteState& Site(const SiteId& id);
  void ProtectSite(const SiteId& id);
  // Whether the site's sign-in stays on this device: the person keeps it here
  // or it is tied to this device. Nothing of it is read, sent or replaced.
  bool StaysHere(const SiteId& id) const;
  void SetLocalSites(std::set<std::string> sites);
  // Ends any exchange about the site and leaves its data as it is.
  void StopSyncing(const SiteId& id);
  void SendProtectedSites();
  void WatchContext(const std::string& context_id);
  void MarkDirty(const SiteId& id, base::TimeDelta delay);
  void SchedulePush(const SiteId& id, base::TimeDelta delay);
  void PushSite(SiteId id);
  // Reads the partition's cookies, localStorage and IndexedDB manifests of
  // the site into a bundle (no version).
  using SiteReadCallback =
      base::OnceCallback<void(std::optional<v1::SiteBundle>)>;
  void ReadSite(const SiteId& id, SiteReadCallback done);
  void OnSiteCookies(SiteId id,
                     SiteReadCallback done,
                     const net::CookieList& cookies);
  void OnSiteRead(SiteId id,
                  uint64_t generation,
                  std::optional<v1::SiteBundle> read);
  void AnswerFlushes(SiteState& site, const SiteId& id, bool flushed);
  void ApplyBundle(const SiteId& id, v1::SiteBundle bundle);
  void ReadApplyCookies(const SiteId& id);
  void OnApplyCookies(SiteId id, const net::CookieList& jar);
  void ApplyOrigins(const SiteId& id, std::shared_ptr<ApplyOutcome> outcome);
  bool YieldToLocalEdit(const SiteId& id);
  void OnBundleApplied(SiteId id, std::shared_ptr<ApplyOutcome> outcome);
  void OnApplyReadBack(SiteId id,
                       std::shared_ptr<ApplyOutcome> outcome,
                       std::optional<v1::SiteBundle> read);
  void FailApply(const SiteId& id);
  void FinishApply(const SiteId& id);

  // Origins of open tabs.
  void OpenOrigin(const OriginKey& key);
  void WatchOrigin(const OriginKey& key);
  void CloseOrigin(const OriginKey& key);
  void StorageChanged(const OriginKey& key);
  void CookieChanged(const std::string& context_id,
                     const net::CanonicalCookie& cookie,
                     bool removed);

  // History and bookmarks.
  bool Accepted(std::string_view capability) const;
  std::string NextRequestId();
  void SetCursor(const std::string& vault_id, const char* kind, int64_t cursor);
  // Drops the item state of vaults no context is bound to any more.
  void PruneItemState();
  void OnItemsReply(const v1::ItemsReply& reply);
  // The Space of a tab's page, if its partition really is that Space's.
  std::optional<std::string> AttributableContext(
      content::WebContents* contents,
      content::RenderFrameHost* frame) const;
  void RecordNavigation(content::WebContents* contents,
                        content::NavigationHandle* navigation);
  void RecordTitle(content::WebContents* contents,
                   content::NavigationEntry* entry);
  void QueueHistory(const std::string& vault_id,
                    v1::HistoryItem item,
                    bool deleted,
                    base::TimeDelta hold = base::TimeDelta());
  void ScheduleHistoryFlush(base::TimeDelta delay);
  void FlushHistoryDeltas();
  void OnHistorySync(v1::ItemsSync sync);
  void OnHistoryApplied(std::string vault_id, std::optional<int64_t> cursor);
  void FlushBookmarks();
  void ScheduleBookmarksFlush();
  void OnBookmarksSync(v1::ItemsSync sync);
  void ApplyBookmarksSync(v1::ItemsSync sync);
  void ForgetInFlightBookmark(const std::string& id);
  void ResetBookmarkState();
  void PublishSpaces();

  const raw_ptr<Profile> profile_;
  const SyncConfig config_;
  raw_ptr<history::HistoryService> history_;
  raw_ptr<bookmarks::BookmarkModel> bookmarks_;
  base::SequenceBound<SyncStateFile> state_file_;

  bool state_loaded_ = false;
  bool shutting_down_ = false;
  // The daemon's node id: a new one means a new store.
  std::string node_id_;
  // An empty value means the user must choose a new Identity for this Space.
  std::map<std::string, std::string> bindings_;  // contextId -> vaultId
  base::DictValue vault_instances_;  // vaultId -> stable local instanceId
  // vaultId -> { "bookmarks" | "history": HLC } (persisted, v1::ItemCursors()).
  base::DictValue cursors_;
  base::OneShotTimer state_write_timer_;
  base::CallbackListSubscription closing_subscription_;
  base::RepeatingClosureList agent_access_observers_;

  std::unique_ptr<SyncSocket> socket_;
  std::unique_ptr<IndexedDbSync> indexeddb_;
  bool welcomed_ = false;
  bool can_preserve_sessions_ = false;
  std::set<std::string> accepted_capabilities_;
  base::TimeDelta backoff_;
  base::OneShotTimer reconnect_timer_;

  std::map<std::string, std::unique_ptr<CookieWatcher>> cookie_watchers_;
  std::map<SiteId, SiteState> sites_;
  // The daemon's list, for every Space. Each Welcome brings it.
  std::set<std::string> local_sites_;

  BrowserTabStripTracker tab_strip_tracker_{this, this};
  std::map<OriginKey, size_t> open_origins_;
  std::map<OriginKey, std::unique_ptr<StorageWatcher>> storage_watchers_;
  std::map<content::WebContents*, std::unique_ptr<TabOrigin>> tab_origins_;

  base::ScopedObservation<history::HistoryService,
                          history::HistoryServiceObserver>
      history_observation_{this};
  // Deletions have no source field: guard the daemon's own, by URL.
  std::map<std::string, base::TimeTicks> remote_deletions_;
  std::map<std::string, VaultHistory> vault_history_;  // vaultId ->
  std::map<base::Time, VisitSource> visit_sources_;
  base::OneShotTimer history_flush_timer_;
  base::CancelableTaskTracker history_tasks_;

  std::map<std::string, InFlight> in_flight_;  // requestId ->
  uint64_t item_seq_ = 0;
  uint64_t request_counter_ = 0;

  base::ScopedObservation<bookmarks::BookmarkModel,
                          bookmarks::BookmarkModelObserver>
      bookmarks_observation_{this};
  bool applying_remote_bookmarks_ = false;
  // BookmarksSync pages that came before the model loaded.
  std::vector<v1::ItemsSync> pending_remote_bookmarks_;
  // Item id -> BookmarkDigest() of each bookmark the daemon has from or sent
  // to this browser (persisted): local edits are what differs from it.
  std::map<std::string, std::string> bookmarks_synced_;
  // Local bookmarks are offered only once the daemon's catch-up on this
  // connection is applied, so a bookmark both sides have is matched, not
  // duplicated.
  bool bookmarks_caught_up_ = false;
  // When the last local bookmark edit was made (milliseconds, persisted): the
  // HLC of the edits it sends.
  double bookmarks_changed_at_ = 0;
  base::OneShotTimer bookmarks_flush_timer_;

  // spaceId -> SpaceToJson() (persisted) and its version.
  std::map<std::string, base::DictValue> spaces_;
  int64_t spaces_version_ = 0;

  base::WeakPtrFactory<SquishySyncService> weak_factory_{this};
};

}  // namespace squishy_sync

#endif  // CHROME_BROWSER_EXECUTOR_SQUISHY_SYNC_SQUISHY_SYNC_SERVICE_H_
