// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/executor/squishy_sync/squishy_sync_service.h"

#include <algorithm>
#include <cmath>
#include <utility>
#include <vector>

#include "base/barrier_callback.h"
#include "base/barrier_closure.h"
#include "base/command_line.h"
#include "base/functional/bind.h"
#include "base/functional/callback_helpers.h"
#include "base/json/json_reader.h"
#include "base/logging.h"
#include "base/memory/raw_ref.h"
#include "base/no_destructor.h"
#include "base/strings/strcat.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/bind_post_task.h"
#include "base/task/sequenced_task_runner.h"
#include "base/task/thread_pool.h"
#include "chrome/browser/after_startup_task_utils.h"
#include "chrome/browser/executor/context_partition.h"
#include "chrome/browser/executor/malleable_config/malleable_config.h"
#include "chrome/browser/executor/squishy_sync/context_metadata.h"
#include "chrome/browser/executor/squishy_sync/squishy_sync_service_factory.h"
#include "chrome/browser/executor/squishy_sync/squishy_sync_switches.h"
#include "chrome/browser/executor/squishy_sync/sync_bookmarks.h"
#include "chrome/browser/executor/squishy_sync/sync_commands.h"
#include "chrome/browser/executor/squishy_sync/sync_cookies.h"
#include "chrome/browser/executor/squishy_sync/sync_state_file.h"
#include "chrome/browser/lifetime/application_lifetime_desktop.h"
#include "chrome/browser/lifetime/browser_shutdown.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "components/bookmarks/browser/bookmark_model.h"
#include "components/bookmarks/browser/bookmark_node.h"
#include "components/bookmarks/common/bookmark_metrics.h"
#include "components/history/core/browser/history_backend.h"
#include "components/history/core/browser/history_database.h"
#include "components/history/core/browser/history_db_task.h"
#include "components/history/core/browser/history_service.h"
#include "components/history/core/browser/history_types.h"
#include "components/history/core/browser/url_database.h"
#include "components/services/storage/public/mojom/local_storage_control.mojom.h"
#include "content/public/browser/navigation_controller.h"
#include "content/public/browser/navigation_entry.h"
#include "content/public/browser/navigation_handle.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/storage_partition.h"
#include "content/public/browser/web_contents.h"
#include "content/public/browser/web_contents_observer.h"
#include "mojo/public/cpp/bindings/callback_helpers.h"
#include "mojo/public/cpp/bindings/receiver.h"
#include "mojo/public/cpp/bindings/remote.h"
#include "net/base/network_interfaces.h"
#include "net/cookies/canonical_cookie.h"
#include "net/cookies/cookie_change_dispatcher.h"
#include "net/cookies/cookie_options.h"
#include "net/cookies/cookie_util.h"
#include "net/device_bound_sessions/session_access.h"
#include "services/network/public/mojom/cookie_manager.mojom.h"
#include "third_party/blink/public/common/storage_key/storage_key.h"
#include "third_party/blink/public/mojom/dom_storage/storage_area.mojom.h"
#include "ui/base/page_transition_types.h"
#include "url/origin.h"
#include "url/url_constants.h"

namespace squishy_sync {

namespace {

constexpr int kMaxApplyRetries = 3;
constexpr base::TimeDelta kInitialBackoff = base::Seconds(1);
constexpr base::TimeDelta kMaxBackoff = base::Seconds(30);
constexpr base::TimeDelta kCookieDebounce = base::Milliseconds(250);
constexpr base::TimeDelta kStorageDebounce = base::Milliseconds(300);
// A site this partition never synced waits for the daemon's own bundles
// after Welcome: pushing first would turn every fresh visit into a conflict.
constexpr base::TimeDelta kSeedDelay = base::Seconds(3);
// Long enough for most pages to set their title before the visit is sent.
constexpr base::TimeDelta kHistoryDebounce = base::Seconds(1);
// How long a visit without a page title waits for one.
constexpr base::TimeDelta kTitleWait = base::Seconds(3);
// A visit's Space is known until history reports it. The history database
// can take a while to answer during startup.
constexpr base::TimeDelta kVisitSourceTtl = base::Minutes(10);
constexpr size_t kMaxVisitSources = 4096;
// HistoryTabHelper stops recording a page's title changes after a few too.
constexpr int kMaxTitleUpdates = 5;
constexpr base::TimeDelta kBookmarksDebounce = base::Milliseconds(500);
constexpr base::TimeDelta kEchoGuardTtl = base::Seconds(10);
constexpr base::TimeDelta kStateWriteDelay = base::Seconds(1);
// Under the profile: snapshots there can hard-link IndexedDB files.
constexpr char kIndexedDbWorkDir[] = "MalleableSyncIndexedDB";
// The cursor kinds of v1::ItemCursors(), named as their capabilities.
constexpr char kHistoryCursor[] = "history";
constexpr char kBookmarksCursor[] = "bookmarks";
constexpr char kHistoryCapability[] = "history";
constexpr char kBookmarksCapability[] = "bookmarks";
// The item state's format in the state file. Earlier formats synced visits
// with no Space attribution: none of their item state is kept.
constexpr int kItemsVersion = 2;

bool Supersedes(const v1::SiteBundle& update,
                int64_t epoch,
                const std::string& node_id) {
  return update.epoch > epoch ||
         (update.epoch == epoch && update.node_id != node_id);
}

bool IsHttpUrl(const GURL& url) {
  return url.is_valid() && url.SchemeIsHTTPOrHTTPS();
}

double NowMs() {
  return base::Time::Now().InMillisecondsFSinceUnixEpoch();
}

int64_t NowHlc() {
  return static_cast<int64_t>(std::floor(NowMs()));
}

std::string ContextOfContents(content::WebContents* contents) {
  return executor::GetContextIdForWebContents(contents).value_or(
      kDefaultContextId);
}

int64_t Integer(const base::DictValue& dict, std::string_view key) {
  const std::optional<double> value = dict.FindDouble(key);
  return value && std::isfinite(*value) && *value > 0
             ? static_cast<int64_t>(*value)
             : 0;
}

// Nothing to contribute: a push of it could only erase another device's
// session.
bool IsEmptyBundle(const v1::SiteBundle& bundle) {
  if (!bundle.cookies.empty() || !bundle.opfs_manifests.empty()) {
    return false;
  }
  return std::ranges::all_of(bundle.origins, [](const v1::OriginEntry& entry) {
    const base::ListValue* files =
        entry.native_indexed_db ? entry.native_indexed_db->FindList("files")
                                : nullptr;
    return entry.local_storage.empty() && (!files || files->empty()) &&
           entry.passthrough.empty();
  });
}

// The daemon may replay visits it already sent. Only add a visit whose exact
// time this URL does not have yet; runs on Chromium's history sequence.
struct RemoteVisit {
  GURL url;
  std::u16string title;
  base::Time time;
};
void AddRemoteVisits(std::vector<RemoteVisit> visits,
                     std::map<std::string, double> deleted,
                     history::HistoryBackend* backend,
                     history::URLDatabase* urls) {
  if (!urls) {
    return;
  }
  for (const RemoteVisit& visit : visits) {
    const history::QueryURLAndVisitsResult existing =
        backend->QueryURLAndVisits(visit.url,
                                   history::VisitQuery404sPolicy::kInclude404s);
    if (existing.success &&
        std::ranges::any_of(existing.visits, [&](const auto& row) {
          return row.visit_time == visit.time;
        })) {
      continue;
    }
    // A real visit (AddPage() makes none for SOURCE_SYNCED). The title goes
    // in the insert, not as a second task per URL.
    history::HistoryAddPageArgs page;
    page.url = visit.url;
    page.top_level_url = visit.url;
    page.frame_url = visit.url;
    page.time = visit.time;
    page.visit_source = history::SOURCE_SYNCED;
    page.title = visit.title;
    backend->AddPage(page);
  }
  // A deletion removes the URL's row unless it was visited after it.
  std::vector<GURL> matches;
  for (const auto& [spec, cutoff] : deleted) {
    history::URLRow row;
    if (urls->GetRowForURL(GURL(spec), &row) &&
        row.last_visit().InMillisecondsFSinceUnixEpoch() <= cutoff) {
      matches.push_back(row.url());
    }
  }
  if (!matches.empty()) {
    backend->DeleteURLs(matches);
  }
}

// Applies one HistorySync page on the history sequence, then reports back.
class ApplyHistoryTask : public history::HistoryDBTask {
 public:
  ApplyHistoryTask(std::vector<RemoteVisit> visits,
                   std::map<std::string, double> deleted,
                   base::OnceClosure done)
      : visits_(std::move(visits)),
        deleted_(std::move(deleted)),
        done_(std::move(done)) {}

  bool RunOnDBThread(history::HistoryBackend* backend,
                     history::HistoryDatabase* db) override {
    AddRemoteVisits(std::move(visits_), std::move(deleted_), backend, db);
    return true;
  }

  void DoneRunOnMainThread() override { std::move(done_).Run(); }

 private:
  std::vector<RemoteVisit> visits_;
  std::map<std::string, double> deleted_;
  base::OnceClosure done_;
};

auto& MetadataObservers() {
  static base::NoDestructor<base::RepeatingCallbackList<void(
      Profile*, MetadataEvent, const base::DictValue&)>>
      observers;
  return *observers;
}

// The token of the config file's syncTokenFile (ApplyConfigFile()). Never put
// on the command line, which chrome://version shows.
std::string& ConfigFileToken() {
  static base::NoDestructor<std::string> token;
  return *token;
}

}  // namespace

std::string SanitizeDeviceId(std::string_view raw) {
  std::string id;
  for (char c : raw) {
    const bool allowed = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
                         (c >= '0' && c <= '9') || c == '.' || c == '_' ||
                         c == ':' || c == '@' || c == '-';
    id.push_back(allowed ? c : '-');
    if (id.size() == 128) {
      break;
    }
  }
  return id.empty() ? std::string("malleable") : id;
}

base::CallbackListSubscription ObserveMetadata(MetadataCallback callback) {
  return MetadataObservers().Add(std::move(callback));
}

base::CallbackListSubscription ObserveAgentAccess(
    Profile* profile,
    base::RepeatingClosure callback) {
  if (auto* service = SquishySyncServiceFactory::GetForProfile(profile)) {
    return service->ObserveAgentAccess(std::move(callback));
  }
  return {};
}

void PublishMetadata(Profile* profile,
                     const base::DictValue& space,
                     const std::string& mutation_id) {
  if (auto* service = SquishySyncServiceFactory::GetForProfile(profile)) {
    service->PublishSpace(space, mutation_id);
  }
}

void BindContextToVault(Profile* profile,
                        const std::string& context_id,
                        const std::string& vault_id,
                        const std::string& instance_id) {
  if (auto* service = SquishySyncServiceFactory::GetForProfile(profile)) {
    service->BindContext(context_id, vault_id, instance_id);
  }
}

// SyncConfig -----------------------------------------------------------------

SyncConfig::SyncConfig() = default;
SyncConfig::SyncConfig(const SyncConfig&) = default;
SyncConfig& SyncConfig::operator=(const SyncConfig&) = default;
SyncConfig::~SyncConfig() = default;

// static
std::optional<SyncConfig> SyncConfig::FromCommandLine() {
  const base::CommandLine* command_line =
      base::CommandLine::ForCurrentProcess();
  const std::string raw_url =
      command_line->GetSwitchValueASCII(switches::kSquishySyncUrl);
  if (raw_url.empty()) {
    return std::nullopt;
  }
  SyncConfig config;
  config.token =
      command_line->GetSwitchValueASCII(switches::kSquishySyncToken);
  if (config.token.empty()) {
    config.token = malleable_config::SyncEnvironmentToken();
  }
  if (config.token.empty()) {
    config.token = ConfigFileToken();
  }
  // The token also rides the upgrade as ?token= (both forms are accepted by
  // the daemon); the URL is only ever logged as host:port.
  config.url = v1::ClientSocketUrl(GURL(raw_url), config.token);
  if (!config.url.is_valid()) {
    LOG(ERROR) << "--" << switches::kSquishySyncUrl << "=" << raw_url
               << " is not an http(s) or ws(s) URL; sync is off";
    return std::nullopt;
  }
  config.device_id = SanitizeDeviceId(
      command_line->HasSwitch(switches::kMalleableDeviceId)
          ? command_line->GetSwitchValueASCII(switches::kMalleableDeviceId)
          : net::GetHostName());
  const std::string role =
      command_line->GetSwitchValueASCII(switches::kMalleableDeviceRole);
  if (role == "headless") {
    config.role = DeviceRole::kHeadless;
  } else if (role == "interactive") {
    config.role = DeviceRole::kInteractive;
  } else {
    config.role = command_line->HasSwitch("headless")
                      ? DeviceRole::kHeadless
                      : DeviceRole::kInteractive;
  }
  return config;
}

// static
void SyncConfig::ApplyConfigFile() {
  const malleable_config::Config* file = malleable_config::Get();
  if (!file) {
    return;
  }
  base::CommandLine& command_line = *base::CommandLine::ForCurrentProcess();
  if (file->device_id) {
    malleable_config::AppendSwitchIfAbsent(
        command_line, switches::kMalleableDeviceId, *file->device_id);
  }
  if (file->device_role) {
    malleable_config::AppendSwitchIfAbsent(
        command_line, switches::kMalleableDeviceRole, *file->device_role);
  }
  // The token is the config's daemon's: it goes only to that daemon, never
  // to one --malleable-sync-url names instead.
  if (!file->sync_url || command_line.HasSwitch(switches::kSquishySyncUrl)) {
    return;
  }
  command_line.AppendSwitchASCII(switches::kSquishySyncUrl,
                                 file->sync_url->spec());
  if (file->sync_token_file) {
    std::string error;
    std::optional<std::string> token =
        malleable_config::ReadTokenFile(*file->sync_token_file, &error);
    if (token) {
      ConfigFileToken() = std::move(*token);
    } else {
      LOG(ERROR) << "Executor Browse config " << file->path
                 << ": syncTokenFile ignored: " << error;
    }
  }
}

// Watchers -------------------------------------------------------------------

// All cookie changes of one partition. Changes the service writes itself are
// filtered by the site's apply state and its fingerprint.
class SquishySyncService::CookieWatcher
    : public network::mojom::CookieChangeListener {
 public:
  CookieWatcher(SquishySyncService& service, std::string context_id)
      : service_(service), context_id_(std::move(context_id)) {
    Observe();
  }
  CookieWatcher(const CookieWatcher&) = delete;
  CookieWatcher& operator=(const CookieWatcher&) = delete;
  ~CookieWatcher() override = default;

  void Observe() {
    content::StoragePartition* partition =
        GetSyncContextPartition(service_->profile_, context_id_);
    if (receiver_.is_bound() || !partition) {
      return;
    }
    partition->GetCookieManagerForBrowserProcess()->AddGlobalChangeListener(
        receiver_.BindNewPipeAndPassRemote());
    // The network service can restart: rebind on the next connection.
    receiver_.set_disconnect_handler(base::BindOnce(
        [](CookieWatcher* watcher) { watcher->receiver_.reset(); },
        base::Unretained(this)));
  }

  void OnCookieChange(const net::CookieChangeInfo& change) override {
    // OVERWRITE is the first half of a replacement; the insert follows.
    if (change.cause == net::CookieChangeCause::OVERWRITE ||
        change.cause == net::CookieChangeCause::INSERTED_NO_CHANGE_OVERWRITE ||
        !IsSyncableCookie(change.cookie)) {
      return;
    }
    service_->CookieChanged(context_id_, change.cookie,
                            net::CookieChangeCauseIsDeletion(change.cause));
  }

 private:
  const raw_ref<SquishySyncService> service_;
  const std::string context_id_;
  mojo::Receiver<network::mojom::CookieChangeListener> receiver_{this};
};

// localStorage of one open first-party origin. Browser-side writes (an
// applied bundle) have no renderer source and are never echoed.
class SquishySyncService::StorageWatcher
    : public blink::mojom::StorageAreaObserver {
 public:
  StorageWatcher(SquishySyncService& service, const OriginKey& key)
      : service_(service), key_(key) {
    Bind();
  }

 private:
  using Source = blink::mojom::StorageAreaSourcePtr;
  using Bytes = std::vector<uint8_t>;
  void Bind() {
    auto* partition = GetSyncContextPartition(service_->profile_, key_.first);
    const auto origin = ParseStorageOrigin(key_.second);
    if (!partition || !origin.has_value()) {
      return;
    }
    partition->GetLocalStorageControl()->BindStorageArea(
        blink::StorageKey::CreateFirstParty(*origin),
        area_.BindNewPipeAndPassReceiver());
    area_->AddObserver(receiver_.BindNewPipeAndPassRemote());
    area_.set_disconnect_handler(
        base::BindOnce(&StorageWatcher::Disconnected, base::Unretained(this)));
  }
  void Disconnected() {
    area_.reset();
    receiver_.reset();
    reconnect_.Start(FROM_HERE, kInitialBackoff, this, &StorageWatcher::Bind);
  }
  void KeyChanged(const Bytes&,
                  const Bytes&,
                  const std::optional<Bytes>&,
                  Source source) override {
    if (source) {
      service_->StorageChanged(key_);
    }
  }
  void KeyChangeFailed(const Bytes&, Source) override {}
  void KeyDeleted(const Bytes&,
                  const std::optional<Bytes>&,
                  Source source) override {
    if (source) {
      service_->StorageChanged(key_);
    }
  }
  void AllDeleted(bool was_nonempty, Source source) override {
    if (was_nonempty && source) {
      service_->StorageChanged(key_);
    }
  }
  void ShouldSendOldValueOnMutations(bool) override {}

  const raw_ref<SquishySyncService> service_;
  const OriginKey key_;
  mojo::Remote<blink::mojom::StorageArea> area_;
  mojo::Receiver<blink::mojom::StorageAreaObserver> receiver_{this};
  base::OneShotTimer reconnect_;
};

// A page can write storage and close before the first coalesced tab UI
// update. Observe each commit and count the tabs of the origin directly.
class SquishySyncService::TabOrigin : public content::WebContentsObserver {
 public:
  TabOrigin(SquishySyncService& service, content::WebContents* contents)
      : content::WebContentsObserver(contents), service_(service) {
    // The partition is fixed at creation: watch it before the first response.
    service_->WatchContext(ContextOfContents(contents));
    Update();
  }

  ~TabOrigin() override {
    if (key_ && !service_->shutting_down_) {
      service_->CloseOrigin(*key_);
    }
  }

  void PrimaryPageChanged(content::Page& page) override { Update(); }

  void DidRedirectNavigation(content::NavigationHandle* navigation) override {
    // The headers came from the previous hop, not the redirect target.
    const auto& chain = navigation->GetRedirectChain();
    if (chain.size() >= 2) {
      CheckResponse(chain[chain.size() - 2], navigation);
    }
  }

  void ReadyToCommitNavigation(content::NavigationHandle* navigation) override {
    CheckResponse(navigation->GetURL(), navigation);
  }

  void OnDeviceBoundSessionAccessed(
      content::RenderFrameHost*,
      const net::device_bound_sessions::SessionAccess& access) override {
    CheckSession(access);
  }

  void OnDeviceBoundSessionAccessed(
      content::NavigationHandle*,
      const net::device_bound_sessions::SessionAccess& access) override {
    CheckSession(access);
  }

  // The Space each history visit of this tab comes from.
  void DidFinishNavigation(content::NavigationHandle* navigation) override {
    service_->RecordNavigation(web_contents(), navigation);
  }

  void TitleWasSet(content::NavigationEntry* entry) override {
    service_->RecordTitle(web_contents(), entry);
  }

  void WebContentsDestroyed() override {
    service_->tab_origins_.erase(web_contents());
  }

 private:
  void CheckResponse(const GURL& url, content::NavigationHandle* navigation) {
    if (v1::IsGoogleBoundSessionResponse(url,
                                         navigation->GetResponseHeaders())) {
      service_->ProtectSite({ContextOfContents(web_contents()), "google.com"});
    }
  }

  void CheckSession(const net::device_bound_sessions::SessionAccess& access) {
    if (access.access_type !=
        net::device_bound_sessions::SessionAccess::AccessType::kTermination) {
      const GURL site = access.session_key.site.GetURL();
      if (site.SchemeIs(url::kHttpsScheme) && site.DomainIs("google.com")) {
        service_->ProtectSite(
            {ContextOfContents(web_contents()), "google.com"});
      }
    }
  }

  void Update() {
    const auto& url = web_contents()->GetLastCommittedURL();
    std::optional<OriginKey> next;
    if (IsHttpUrl(url)) {
      next.emplace(ContextOfContents(web_contents()),
                   url::Origin::Create(url).Serialize());
    }
    if (next == key_) {
      return;
    }
    if (key_) {
      service_->CloseOrigin(*key_);
    }
    key_ = std::move(next);
    if (key_) {
      service_->OpenOrigin(*key_);
    }
  }

  const raw_ref<SquishySyncService> service_;
  std::optional<OriginKey> key_;
};

// All replies, including Mojo disconnects, run on the UI sequence.
struct SquishySyncService::ApplyOutcome {
  v1::SiteBundle bundle;
  size_t failures = 0;
  bool cookies_written = false;
  std::set<CookieKey> removals;

  void Record(base::RepeatingClosure done, bool ok) {
    if (!ok) {
      ++failures;
    }
    done.Run();
  }
};

SquishySyncService::SiteState::SiteState(SquishySyncService* service)
    : callbacks(service) {}
SquishySyncService::SiteState::~SiteState() = default;

SquishySyncService::VaultHistory::VaultHistory() = default;
SquishySyncService::VaultHistory::VaultHistory(VaultHistory&&) = default;
SquishySyncService::VaultHistory& SquishySyncService::VaultHistory::operator=(
    VaultHistory&&) = default;
SquishySyncService::VaultHistory::~VaultHistory() = default;

SquishySyncService::VisitSource::VisitSource() = default;
SquishySyncService::VisitSource::VisitSource(const VisitSource&) = default;
SquishySyncService::VisitSource& SquishySyncService::VisitSource::operator=(
    const VisitSource&) = default;
SquishySyncService::VisitSource::~VisitSource() = default;

SquishySyncService::InFlight::InFlight() = default;
SquishySyncService::InFlight::InFlight(InFlight&&) = default;
SquishySyncService::InFlight& SquishySyncService::InFlight::operator=(
    InFlight&&) = default;
SquishySyncService::InFlight::~InFlight() = default;

// Lifetime -------------------------------------------------------------------

SquishySyncService::SquishySyncService(Profile* profile,
                                           SyncConfig config,
                                           history::HistoryService* history,
                                           bookmarks::BookmarkModel* bookmarks)
    : profile_(profile),
      config_(std::move(config)),
      history_(history),
      bookmarks_(bookmarks),
      state_file_(base::ThreadPool::CreateSequencedTaskRunner(
                      {base::MayBlock(), base::TaskPriority::USER_VISIBLE,
                       base::TaskShutdownBehavior::BLOCK_SHUTDOWN}),
                  profile->GetPath(),
                  config_.device_id,
                  malleable_config::SyncRecoveryKey(config_.token)),
      backoff_(kInitialBackoff) {
  indexeddb_ = std::make_unique<IndexedDbSync>(
      profile, this, config_.url, config_.token,
      profile->GetPath().AppendASCII(kIndexedDbWorkDir));
  if (history_) {
    history_observation_.Observe(history_.get());
  }
  if (bookmarks_) {
    bookmarks_observation_.Observe(bookmarks_.get());
  }
  closing_subscription_ =
      chrome::AddClosingAllBrowsersCallback(base::BindRepeating(
          &SquishySyncService::OnClosingAllBrowsers, base::Unretained(this)));
  state_file_.AsyncCall(&SyncStateFile::Read)
      .Then(base::BindOnce(&SquishySyncService::OnStateLoaded,
                           weak_factory_.GetWeakPtr()));
}

SquishySyncService::~SquishySyncService() = default;

base::CallbackListSubscription SquishySyncService::ObserveAgentAccess(
    base::RepeatingClosure callback) {
  return agent_access_observers_.Add(std::move(callback));
}

void SquishySyncService::Shutdown() {
  shutting_down_ = true;
  closing_subscription_ = {};
  if (state_loaded_) {
    WriteState();
  }
  reconnect_timer_.Stop();
  tab_origins_.clear();
  storage_watchers_.clear();
  history_flush_timer_.Stop();
  history_tasks_.TryCancelAll();
  bookmarks_flush_timer_.Stop();
  state_write_timer_.Stop();
  weak_factory_.InvalidateWeakPtrs();
  sites_.clear();
  socket_.reset();
  indexeddb_.reset();
  cookie_watchers_.clear();
  history_observation_.Reset();
  bookmarks_observation_.Reset();
  history_ = nullptr;
  bookmarks_ = nullptr;
}

// State file -----------------------------------------------------------------

void SquishySyncService::OnStateLoaded(std::optional<base::DictValue> state) {
  if (shutting_down_) {
    return;
  }
  if (state && state->FindInt("version").value_or(0) != v1::kProtocolVersion) {
    // The legacy hub's cursors mean nothing to the daemon.
    state.reset();
  }
  if (state) {
    if (const std::string* node = state->FindString("hubId")) {
      node_id_ = *node;
    }
    if (const base::DictValue* bindings = state->FindDict("vaultBindings")) {
      for (const auto [context_id, vault] : *bindings) {
        if (IsSyncContextId(context_id) && vault.is_string() &&
            (vault.GetString().empty() || v1::IsValidVaultId(vault.GetString()))) {
          bindings_[context_id] = vault.GetString();
        }
      }
    }
    if (const auto* instances = state->FindDict("vaultInstances")) {
      vault_instances_ = instances->Clone();
    }
    // Item state of an earlier format is dropped: its cursors had another
    // shape, and its visits no Space attribution.
    const bool items =
        state->FindInt("itemsVersion").value_or(0) == kItemsVersion;
    if (const base::DictValue* cursors = state->FindDict("cursors");
        cursors && items) {
      cursors_ = cursors->Clone();
    }
    if (items) {
      bookmarks_changed_at_ =
          state->FindDouble("bookmarksChangedAt").value_or(0);
    }
    if (const base::DictValue* contexts = state->FindDict("sites")) {
      for (const auto [context_id, by_site] : *contexts) {
        if (!IsSyncContextId(context_id) || !by_site.is_dict()) {
          continue;
        }
        for (const auto [site_key, value] : by_site.GetDict()) {
          const base::DictValue* fields = value.GetIfDict();
          if (!fields || site_key != v1::SiteKeyForHost(site_key)) {
            continue;
          }
          SiteState& site = Site({context_id, site_key});
          site.epoch = Integer(*fields, "epoch");
          if (const std::string* node = fields->FindString("nodeId")) {
            site.node_id = *node;
          }
          if (const std::string* fingerprint =
                  fields->FindString("fingerprint")) {
            site.fingerprint = *fingerprint;
          }
          site.device_bound = fields->FindBool("deviceBound").value_or(false);
          site.kept = fields->FindBool("kept").value_or(false);
          site.dirty =
              !site.device_bound && fields->FindBool("dirty").value_or(false);
          if (const auto* scopes = fields->FindList("sessionScopes")) {
            site.sessions.Load(*scopes);
          } else if (!site.dirty && site.epoch > 0) {
            site.needs_session_scopes = true;
          }
          if (const base::ListValue* origins = fields->FindList("origins")) {
            for (const base::Value& origin : *origins) {
              if (origin.is_string() &&
                  ParseStorageOrigin(origin.GetString()).has_value()) {
                site.origins.insert(origin.GetString());
              }
            }
          }
          if (const base::DictValue* idb = fields->FindDict("nativeIdb")) {
            for (const auto [origin, manifest] : *idb) {
              if (manifest.is_dict() && site.origins.contains(origin)) {
                site.native_idb[origin] = manifest.GetDict().Clone();
              }
            }
          }
          if (const base::DictValue* kept = fields->FindDict("passthrough")) {
            for (const auto [origin, extra] : *kept) {
              if (extra.is_dict() && site.origins.contains(origin)) {
                site.passthrough[origin] = extra.GetDict().Clone();
              }
            }
          }
          if (const base::ListValue* opfs = fields->FindList("opfs")) {
            site.opfs_manifests = opfs->Clone();
          }
        }
      }
    }
    if (const base::ListValue* spaces = state->FindList("spaces")) {
      for (const base::Value& space : *spaces) {
        const std::string* id =
            space.is_dict() ? space.GetDict().FindString("spaceId") : nullptr;
        if (id) {
          spaces_[*id] = space.GetDict().Clone();
        }
      }
    }
    spaces_version_ = Integer(*state, "spacesVersion");
    if (!node_id_.empty()) {
      indexeddb_->LoadState(state->FindDict("indexedDb"));
    }
    if (const base::DictValue* edits = state->FindDict("pendingChanges");
        edits && items) {
      LoadItemState(*edits);
    }
  }
  // Never synced, the base is empty: the whole local tree is this device's
  // contribution.
  state_loaded_ = true;
  // The first Hello uses Personal. A Welcome lists all Identities in creation
  // order, which must never change this choice, even on a later reconnect.
  bindings_.try_emplace(kDefaultContextId, v1::kDefaultVaultId);
  PruneItemState();
  for (const auto& [context_id, vault] : bindings_) {
    WatchContext(context_id);
  }
  tab_strip_tracker_.Init();
  Connect();
}

void SquishySyncService::OnClosingAllBrowsers(bool closing) {
  if (closing && state_loaded_ && !shutting_down_ &&
      browser_shutdown::GetShutdownType() ==
          browser_shutdown::ShutdownType::kEndSession) {
    // The desktop can exit before any of the open tabs is removed.
    WriteState();
  }
}

void SquishySyncService::ScheduleStateWrite(bool immediate) {
  if (!state_loaded_ || shutting_down_) {
    return;
  }
  if (state_write_timer_.IsRunning() &&
      (!immediate || state_write_timer_.GetCurrentDelay().is_zero())) {
    return;
  }
  state_write_timer_.Start(FROM_HERE,
                           immediate ? base::TimeDelta() : kStateWriteDelay,
                           this, &SquishySyncService::WriteState);
}

void SquishySyncService::WriteState() {
  base::DictValue state;
  state.Set("version", v1::kProtocolVersion);
  // SyncStateFile binds its sealed part to a store id.
  state.Set("hubId", node_id_);
  base::DictValue bindings;
  base::DictValue instances;
  for (const auto& [context_id, vault] : bindings_) {
    bindings.Set(context_id, vault);
    if (const auto* instance = vault_instances_.FindString(vault)) {
      instances.Set(vault, *instance);
    }
  }
  state.Set("vaultBindings", std::move(bindings));
  state.Set("vaultInstances", std::move(instances));
  state.Set("itemsVersion", kItemsVersion);
  state.Set("cursors", cursors_.Clone());
  state.Set("bookmarksChangedAt", bookmarks_changed_at_);
  base::DictValue sites;
  for (const auto& [id, site] : sites_) {
    base::ListValue origins;
    for (const std::string& origin : site.origins) {
      origins.Append(origin);
    }
    base::DictValue idb;
    for (const auto& [origin, manifest] : site.native_idb) {
      idb.Set(origin, manifest.Clone());
    }
    base::DictValue kept;
    for (const auto& [origin, extra] : site.passthrough) {
      kept.Set(origin, extra.Clone());
    }
    auto fields = base::DictValue()
                      .Set("epoch", static_cast<double>(site.epoch))
                      .Set("nodeId", site.node_id)
                      .Set("fingerprint", site.fingerprint)
                      .Set("deviceBound", site.device_bound)
                      .Set("kept", site.kept)
                      .Set("dirty", site.dirty || site.pushing.has_value())
                      .Set("origins", std::move(origins))
                      .Set("nativeIdb", std::move(idb))
                      .Set("passthrough", std::move(kept))
                      .Set("opfs", site.opfs_manifests.Clone());
    if (!site.needs_session_scopes) {
      fields.Set("sessionScopes", site.sessions.Save());
    }
    sites.EnsureDict(id.first)->Set(id.second, std::move(fields));
  }
  state.Set("sites", std::move(sites));
  base::ListValue spaces;
  for (const auto& [id, space] : spaces_) {
    spaces.Append(space.Clone());
  }
  state.Set("spaces", std::move(spaces));
  state.Set("spacesVersion", static_cast<double>(spaces_version_));
  if (indexeddb_) {
    state.Set("indexedDb", indexeddb_->SaveState());
  }
  // URLs and the bookmark tree are sealed with the recovery key.
  base::DictValue edits;
  if (!node_id_.empty()) {
    SaveItemState(edits);
    if (bookmarks_ && bookmarks_->loaded() && !shutting_down_) {
      bookmarks_->CommitPendingWrite();
    }
  }
  state_file_.AsyncCall(&SyncStateFile::Write)
      .WithArgs(std::move(state), std::move(edits));
}

void SquishySyncService::LoadItemState(const base::DictValue& sealed) {
  if (const base::DictValue* items = sealed.FindDict("bookmarkItems")) {
    for (const auto [id, digest] : *items) {
      if (v1::IsValidItemId(id) && digest.is_string()) {
        bookmarks_synced_[id] = digest.GetString();
      }
    }
  }
  const base::DictValue* vaults = sealed.FindDict("history");
  if (!vaults) {
    return;
  }
  for (const auto [vault_id, value] : *vaults) {
    const base::DictValue* fields = value.GetIfDict();
    if (!v1::IsValidVaultId(vault_id) || !fields) {
      continue;
    }
    VaultHistory& vault = vault_history_[vault_id];
    if (const base::DictValue* known = fields->FindDict("known")) {
      for (const auto [url, count] : *known) {
        if (v1::IsSyncableItemUrl(GURL(url)) && count.is_double()) {
          vault.known[url] = static_cast<int64_t>(count.GetDouble());
        } else if (v1::IsSyncableItemUrl(GURL(url)) && count.is_int()) {
          vault.known[url] = count.GetInt();
        }
      }
    }
    const base::ListValue* pending = fields->FindList("pending");
    if (!pending) {
      continue;
    }
    for (const base::Value& entry : *pending) {
      const base::DictValue* change = entry.GetIfDict();
      const std::string* url = change ? change->FindString("url") : nullptr;
      if (!url || !v1::IsSyncableItemUrl(GURL(*url))) {
        continue;
      }
      HistoryChange& restored = vault.pending[*url];
      restored.item.url = *url;
      if (const std::string* title = change->FindString("title")) {
        restored.item.title = *title;
      }
      restored.item.last_visit_time =
          change->FindDouble("lastVisitTime").value_or(0);
      restored.item.visit_count = Integer(*change, "visitCount");
      restored.deleted = change->FindBool("deleted").value_or(false);
      restored.hlc = Integer(*change, "hlc");
      restored.seq = ++item_seq_;
    }
  }
}

void SquishySyncService::SaveItemState(base::DictValue& sealed) const {
  base::DictValue items;
  for (const auto& [id, digest] : bookmarks_synced_) {
    items.Set(id, digest);
  }
  sealed.Set("bookmarkItems", std::move(items));
  base::DictValue vaults;
  for (const auto& [vault_id, vault] : vault_history_) {
    base::DictValue known;
    for (const auto& [url, count] : vault.known) {
      known.Set(url, static_cast<double>(count));
    }
    base::ListValue pending;
    for (const auto& [url, change] : vault.pending) {
      pending.Append(v1::HistoryUpsert(change.item, change.hlc)
                         .Set("deleted", change.deleted));
    }
    vaults.Set(vault_id, base::DictValue()
                             .Set("known", std::move(known))
                             .Set("pending", std::move(pending)));
  }
  sealed.Set("history", std::move(vaults));
}

// Connection -----------------------------------------------------------------

void SquishySyncService::Connect() {
  // The daemon treats an empty Hello as a request for its default Identity.
  if (shutting_down_ || Bindings().empty()) {
    return;
  }
  welcomed_ = false;
  socket_ = std::make_unique<SyncSocket>(this);
  socket_->Connect(profile_->GetDefaultStoragePartition()->GetNetworkContext(),
                   config_.url, config_.token);
}

void SquishySyncService::Reconnect() {
  if (socket_) {
    socket_.reset();
    OnSocketClosed("vault bindings changed");
  }
  reconnect_timer_.Stop();
  backoff_ = kInitialBackoff;
  Connect();
}

void SquishySyncService::ScheduleReconnect() {
  if (shutting_down_ || reconnect_timer_.IsRunning()) {
    return;
  }
  reconnect_timer_.Start(FROM_HERE, backoff_, this,
                         &SquishySyncService::Connect);
  backoff_ = std::min(backoff_ * 2, kMaxBackoff);
}

void SquishySyncService::OnSocketOpen() {
  LOG(WARNING) << "Executor Browse sync: connected to " << config_.url.host() << ":"
               << config_.url.EffectiveIntPort() << " as " << config_.device_id;
  for (auto& [id, watcher] : cookie_watchers_) {
    watcher->Observe();
  }
  SendHello();
}

void SquishySyncService::OnSocketMessage(std::string message) {
  std::optional<base::DictValue> parsed =
      base::JSONReader::ReadDict(message, base::JSON_PARSE_RFC);
  if (!parsed) {
    LOG(WARNING) << "Executor Browse sync: unreadable daemon message";
    return;
  }
  HandleMessage(*parsed);
}

void SquishySyncService::OnSocketClosed(const std::string& reason) {
  LOG(WARNING) << "Executor Browse sync: disconnected: " << reason;
  welcomed_ = false;
  accepted_capabilities_.clear();
  // Item deltas without their Ack are sent again: the daemon skips what it
  // already has. A push without its SiteBundleApplied is pushed again from
  // the current state: the daemon compares versions, so a duplicate is
  // harmless.
  in_flight_.clear();
  for (auto& [vault_id, vault] : vault_history_) {
    for (auto& [url, change] : vault.pending) {
      change.in_flight = false;
    }
  }
  bookmarks_caught_up_ = false;
  for (auto& [id, site] : sites_) {
    if (site.pushing) {
      site.pushing.reset();
      site.dirty = true;
    }
    site.idb_in_flight.clear();
    site.flush_requests.clear();
  }
  if (indexeddb_) {
    indexeddb_->OnSocketClosed();
  }
  ScheduleStateWrite(/*immediate=*/true);
  if (socket_) {
    base::SequencedTaskRunner::GetCurrentDefault()->DeleteSoon(
        FROM_HERE, std::move(socket_));
  }
  ScheduleReconnect();
}

void SquishySyncService::Send(base::DictValue message) {
  if (!socket_ || !socket_->is_open()) {
    return;
  }
  std::optional<std::string> json = v1::EncodeClientMessage(message);
  if (!json) {
    LOG(WARNING) << "Executor Browse sync: unencodable " << *message.FindString("tag");
    return;
  }
  socket_->Send(std::move(*json));
}

std::vector<v1::VaultBinding> SquishySyncService::Bindings() const {
  std::vector<v1::VaultBinding> bindings;
  for (const auto& [context_id, vault] : bindings_) {
    if (!vault.empty()) {
      const auto* instance = vault_instances_.FindString(vault);
      bindings.push_back({context_id, vault, instance ? *instance : ""});
    }
  }
  return bindings;
}

std::optional<std::string> SquishySyncService::VaultOf(
    std::string_view context_id) const {
  const auto it = bindings_.find(std::string(context_id));
  if (it != bindings_.end() && !it->second.empty()) {
    return it->second;
  }
  return std::nullopt;
}

std::vector<std::string> SquishySyncService::ContextsOf(
    std::string_view vault_id) const {
  std::vector<std::string> contexts;
  for (const v1::VaultBinding& binding : Bindings()) {
    if (binding.vault_id == vault_id) {
      contexts.push_back(binding.context_id);
    }
  }
  return contexts;
}

void SquishySyncService::SendHello() {
  const std::string device_name = net::GetHostName();
  const std::vector<v1::VaultBinding> bindings = Bindings();
  Send(v1::Hello(config_.device_id,
                 device_name.empty() ? config_.device_id : device_name,
                 bindings, v1::ItemCursors(cursors_, bindings)));
}

void SquishySyncService::BindContext(const std::string& context_id,
                                     const std::string& vault_id,
                                     const std::string& instance_id) {
  if (shutting_down_ || !IsSyncContextId(context_id) ||
      !v1::IsValidVaultId(vault_id) || instance_id.empty()) {
    return;
  }
  const auto it = bindings_.find(context_id);
  const auto* previous = vault_instances_.FindString(vault_id);
  if (it != bindings_.end() && it->second == vault_id && previous &&
      *previous == instance_id) {
    return;
  }
  if (!previous || *previous != instance_id) {
    // Another instance of the Identity: what this browser shared with the
    // old one means nothing to it.
    vault_history_.erase(vault_id);
    cursors_.Remove(vault_id);
    if (VaultOf(kDefaultContextId) == vault_id) {
      ResetBookmarkState();
    }
  }
  vault_instances_.Set(vault_id, instance_id);
  bindings_[context_id] = vault_id;
  ResetBinding(context_id);
  PruneItemState();
  WatchContext(context_id);
  for (const auto& [key, count] : open_origins_) {
    if (key.first == context_id) {
      WatchOrigin(key);
    }
  }
  ScheduleStateWrite(/*immediate=*/true);
  if (state_loaded_) {
    Reconnect();
  }
}

void SquishySyncService::ResetBinding(const std::string& context_id) {
  // Retain the partition and its origins. Versions, pending requests and
  // remote-only fields all belong to the previous Identity.
  const bool bound = VaultOf(context_id).has_value();
  for (auto& [id, site] : sites_) {
    if (id.first == context_id) {
      site.callbacks.InvalidateWeakPtrs();
      site.push_timer.Stop();
      site.pushing.reset();
      site.applying.reset();
      site.apply_retry_timer.Stop();
      site.apply_retries = 0;
      site.flush_requests.clear();
      site.idb_in_flight.clear();
      site.epoch = 0;
      site.node_id.clear();
      site.fingerprint.clear();
      site.sessions = {};
      site.needs_session_scopes = false;
      site.dirty = bound && !StaysHere(id);
      site.queued_update.reset();
      site.passthrough.clear();
      site.opfs_manifests.clear();
      site.native_idb.clear();
    }
  }
  indexeddb_->ResetContext(context_id);
  if (context_id == kDefaultContextId) {
    // The bookmark tree follows the default Space to its new Identity.
    ResetBookmarkState();
  }
}

// IndexedDbSync::Delegate ----------------------------------------------------

bool SquishySyncService::SendIndexedDbMessage(const std::string& tag,
                                                base::DictValue message) {
  // IndexedDbSync's put is not a message of its own any more: its manifest
  // joins the origin's site bundle, acknowledged by SiteBundleApplied.
  const std::string* context_id = message.FindString("contextId");
  const std::string* origin = message.FindString("origin");
  const base::ListValue* files = message.FindList("files");
  if (tag != "IndexedDbPut" || !context_id || !origin || !files ||
      !IsSyncReady() || !VaultOf(*context_id)) {
    return false;
  }
  const auto parsed = ParseStorageOrigin(*origin);
  if (!parsed.has_value()) {
    return false;
  }
  const SiteId id{*context_id, v1::SiteKeyForOrigin(*parsed)};
  SiteState& site = Site(id);
  // A put waits for a site push, which cannot run during an apply. Release
  // the upload so a bucket swap queued behind it can finish the apply.
  if (StaysHere(id) || site.applying || site.apply_retries) {
    return false;
  }
  base::DictValue manifest;
  if (const std::string* storage_key = message.FindString("storageKey")) {
    manifest.Set("storageKey", *storage_key);
  }
  manifest.Set("files", files->Clone());
  site.native_idb[*origin] = std::move(manifest);
  site.origins.insert(*origin);
  site.idb_in_flight.insert(*origin);
  MarkDirty(id, base::TimeDelta());
  return true;
}

bool SquishySyncService::IsSyncReady() const {
  return socket_ && socket_->is_open() && welcomed_;
}

bool SquishySyncService::PrepareIndexedDbUpload(
    const IndexedDbSync::OriginKey& key) {
  // No leases in v1: the daemon serializes writers with FlushRequest.
  const auto origin = ParseStorageOrigin(key.second);
  return IsSyncReady() && VaultOf(key.first) && origin.has_value() &&
         !StaysHere({key.first, v1::SiteKeyForOrigin(*origin)});
}

bool SquishySyncService::CanApplyIndexedDb(
    const IndexedDbSync::OriginKey& key) {
  const auto origin = ParseStorageOrigin(key.second);
  if (!origin.has_value()) {
    return false;
  }
  const SiteId id{key.first, v1::SiteKeyForOrigin(*origin)};
  const auto& site = Site(id);
  return site.applying && site.applying->cookies_written &&
         !StaysHere(id) && !site.dirty;
}

void SquishySyncService::OnIndexedDbStateChanged() {
  ScheduleStateWrite(/*immediate=*/!IsSyncReady());
}

// Daemon messages ------------------------------------------------------------

void SquishySyncService::HandleMessage(const base::DictValue& message) {
  const std::string* tag = message.FindString("tag");
  if (!tag) {
    return;
  }
  if (*tag == v1::tags::kWelcome) {
    OnWelcome(message);
    return;
  }
  if (*tag == "Ack" || *tag == "Error") {
    if (std::optional<v1::ItemsReply> reply = v1::ParseItemsReply(message)) {
      OnItemsReply(*reply);
    }
    if (*tag == "Ack") {
      return;
    }
  }
  // A deleted binding can be reported live or rejected during Hello. Keep
  // the local partition intact and let the other Spaces continue syncing.
  if (*tag == "Error") {
    const auto* code = message.FindString("code");
    const auto* vault = message.FindString("vaultId");
    if (code && vault &&
        (*code == "vault_deleted" ||
         (message.FindBool("fatal").value_or(false) &&
          (*code == "unknown_vault" || *code == "vault_replaced")))) {
      for (auto& [context_id, bound] : bindings_) {
        if (bound == *vault) {
          bound.clear();
          ResetBinding(context_id);
        }
      }
      vault_instances_.Remove(*vault);
      PruneItemState();
      ScheduleStateWrite(/*immediate=*/true);
    }
    return;
  }
  if (*tag == v1::tags::kCommandRequest) {
    // Commands work before Welcome too.
    OnCommandRequest(message);
    return;
  }
  if (!welcomed_) {
    return;
  }
  if (*tag == v1::tags::kSiteBundleUpdate) {
    OnSiteBundleUpdate(message);
  } else if (*tag == v1::tags::kSiteBundleApplied) {
    OnSiteBundleApplied(message);
  } else if (*tag == v1::tags::kSiteConflictDetected) {
    // The winner arrives as a SiteBundleUpdate; the loser is stashed in the
    // daemon (sq conflicts), never applied here.
    const std::string* site = message.FindString("siteKey");
    LOG(WARNING) << "Executor Browse sync: conflict on "
                 << (site ? *site : std::string("?"))
                 << "; the other version is kept in the daemon's conflicts";
  } else if (*tag == v1::tags::kFlushRequest) {
    OnFlushRequest(message);
  } else if (*tag == v1::tags::kHistorySync ||
             *tag == v1::tags::kBookmarksSync) {
    std::optional<v1::ItemsSync> sync = v1::ParseItemsSync(message);
    if (!sync) {
      LOG(WARNING) << "Executor Browse sync: ignoring an invalid " << *tag;
    } else if (sync->is_bookmarks) {
      OnBookmarksSync(std::move(*sync));
    } else {
      OnHistorySync(std::move(*sync));
    }
  } else if (*tag == v1::tags::kSpaceMetadataSync) {
    OnSpaceMetadataSync(message);
  } else if (*tag == v1::tags::kLocalSites) {
    SetLocalSites(v1::ParseSiteKeys(message.FindList("sites")));
  } else if (*tag == v1::tags::kAgentAccessChanged) {
    // Anyone can request access. Invalidate the list without passing a
    // reviewRequestId that would open a consent dialog.
    agent_access_observers_.Notify();
  }
}

void SquishySyncService::OnWelcome(const base::DictValue& message) {
  std::optional<v1::Welcome> welcome = v1::ParseWelcome(message);
  if (!welcome) {
    LOG(ERROR) << "Executor Browse sync: the daemon speaks another protocol version";
    if (socket_) {
      socket_.reset();
      OnSocketClosed("protocol mismatch");
    }
    return;
  }
  if (welcome->node_id != node_id_) {
    if (!node_id_.empty()) {
      LOG(WARNING) << "Executor Browse sync: a new daemon store; offering local "
                      "state again";
    }
    // Versions of another store mean nothing here. Local state stays and is
    // offered to the new store as never synced.
    node_id_ = welcome->node_id;
    for (auto& [id, site] : sites_) {
      site.callbacks.InvalidateWeakPtrs();
      site.applying.reset();
      site.apply_retry_timer.Stop();
      site.apply_retries = 0;
      site.queued_update.reset();
      site.epoch = 0;
      site.node_id.clear();
      site.fingerprint.clear();
      site.sessions = {};
      site.needs_session_scopes = false;
      site.dirty = !StaysHere(id) && !site.origins.empty();
    }
    cursors_.clear();
    for (auto& [vault_id, vault] : vault_history_) {
      vault.known.clear();
    }
    bookmarks_synced_.clear();
    in_flight_.clear();
    indexeddb_->ResetForNewHub(/*stop_watching=*/false);
  }
  vault_instances_ = std::move(welcome->vault_instances);
  accepted_capabilities_ = {welcome->accepted_capabilities.begin(),
                            welcome->accepted_capabilities.end()};
  can_preserve_sessions_ =
      accepted_capabilities_.contains("session-cookie-preservation");
  bookmarks_caught_up_ = false;
  // Before anything is offered below.
  SetLocalSites(std::move(welcome->local_sites));
  welcomed_ = true;
  SendProtectedSites();
  backoff_ = kInitialBackoff;
  LOG(WARNING) << "Executor Browse sync: welcomed by " << node_id_ << " ("
               << welcome->vault_ids.size() << " vaults)";
  MetadataObservers().Notify(profile_, MetadataEvent::kCaughtUp,
                             base::DictValue());
  if (config_.role == DeviceRole::kHeadless) {
    // Startup otherwise ends when a visible page finishes loading, or after
    // the failsafe timeout; no BEST_EFFORT task (the Bookmarks write among
    // them) runs until then.
    AfterStartupTaskUtils::OnSquishySyncCaughtUp();
  }
  indexeddb_->OnCaughtUp(indexeddb_->applied_revision());
  for (auto& [id, site] : sites_) {
    if (site.dirty) {
      SchedulePush(id, site.epoch == 0 ? kSeedDelay : base::TimeDelta());
    }
  }
  PublishSpaces();
  FlushHistoryDeltas();
  FlushBookmarks();
  ScheduleStateWrite(/*immediate=*/true);
}

void SquishySyncService::OnSiteBundleUpdate(const base::DictValue& message) {
  std::optional<v1::SiteBundle> bundle = v1::ParseSiteBundle(message);
  if (!bundle) {
    LOG(WARNING) << "Executor Browse sync: ignoring an invalid site bundle";
    return;
  }
  for (const std::string& context_id : ContextsOf(bundle->vault_id)) {
    const SiteId id{context_id, bundle->site_key};
    SiteState& site = Site(id);
    if (StaysHere(id)) {
      continue;
    }
    if (bundle->epoch == site.epoch && bundle->node_id == site.node_id) {
      // Bootstrap a clean pre-marker profile from the matching replay. Never
      // overwrite a removal observed before the replay arrived.
      if (site.needs_session_scopes) {
        site.needs_session_scopes = false;
        site.sessions.LoadBase(*bundle);
        if (site.dirty) {
          SchedulePush(id, base::TimeDelta());
        }
        ScheduleStateWrite();
      }
      continue;
    }
    if (bundle->epoch < site.epoch ||
        (site.queued_update && bundle->epoch < site.queued_update->epoch)) {
      continue;
    }
    if (site.pushing || site.applying) {
      site.queued_update = bundle->Clone();
      continue;
    }
    if (site.dirty) {
      // Unsent local edits: offer them on their base first, so the daemon
      // keeps the loser of the two as a conflict instead of this device
      // silently dropping it. The update follows the push's answer.
      site.apply_retry_timer.Stop();
      site.apply_retries = 0;
      site.queued_update = bundle->Clone();
      site.push_timer.Stop();
      PushSite(id);
      continue;
    }
    if (site.apply_retries) {
      if (site.queued_update && site.apply_retry_timer.IsRunning() &&
          !Supersedes(*bundle, site.queued_update->epoch,
                      site.queued_update->node_id)) {
        continue;
      }
      site.apply_retry_timer.Stop();
      site.apply_retries = 0;
      site.queued_update.reset();
      ApplyBundle(id, bundle->Clone());
      continue;
    }
    ApplyBundle(id, bundle->Clone());
  }
}

void SquishySyncService::OnSiteBundleApplied(const base::DictValue& message) {
  std::optional<v1::SiteBundleApplied> applied =
      v1::ParseSiteBundleApplied(message);
  if (!applied) {
    return;
  }
  for (const std::string& context_id : ContextsOf(applied->vault_id)) {
    const SiteId id{context_id, applied->site_key};
    const auto it = sites_.find(id);
    if (it == sites_.end() || !it->second.pushing) {
      continue;
    }
    SiteState& site = it->second;
    // The daemon's own node holds this version: the push won (or had no
    // rival). Otherwise another device's version won, and comes next.
    const bool won = applied->node_id == node_id_;
    std::set<std::string> idb = std::exchange(site.idb_in_flight, {});
    if (won) {
      site.epoch = applied->epoch;
      site.node_id = applied->node_id;
      site.fingerprint = *site.pushing;
    }
    site.pushing.reset();
    for (const std::string& origin : idb) {
      auto ack = base::DictValue()
                     .Set("contextId", context_id)
                     .Set("origin", origin)
                     .Set("revision", static_cast<double>(applied->epoch));
      if (won) {
        indexeddb_->OnIndexedDbApplied(ack);
      } else {
        ack.Set("status", 409);
        ack.Set("message", "another device's version won");
        indexeddb_->OnIndexedDbRejected(ack);
      }
    }
    ScheduleStateWrite();
    FinishApply(id);
  }
}

void SquishySyncService::OnFlushRequest(const base::DictValue& message) {
  std::optional<v1::FlushRequest> request = v1::ParseFlushRequest(message);
  if (!request) {
    return;
  }
  const std::vector<std::string> contexts = ContextsOf(request->vault_id);
  if (contexts.empty() || request->site_key.empty() ||
      request->site_key != v1::SiteKeyForHost(request->site_key)) {
    Send(v1::FlushAck(request->request_id, request->vault_id, request->site_key,
                      /*flushed=*/false));
    return;
  }
  // One answer per request: the first context bound to the vault holds it.
  const SiteId id{contexts.front(), request->site_key};
  SiteState& site = Site(id);
  site.flush_requests.push_back(request->request_id);
  if (StaysHere(id)) {
    AnswerFlushes(site, id, /*flushed=*/false);
    return;
  }
  // Snapshot IndexedDB now (its manifests join the bundle), then read and
  // push whatever differs from the daemon's version.
  std::vector<std::string> origins(site.origins.begin(), site.origins.end());
  auto push = base::BindOnce(
      [](base::WeakPtr<SquishySyncService> self, SiteId id) {
        if (!self) {
          return;
        }
        SiteState& site = self->Site(id);
        for (const std::string& origin : site.origins) {
          if (self->indexeddb_->HasUnsentChange({id.first, origin})) {
            // The daemon would replace what it never got.
            self->AnswerFlushes(site, id, /*flushed=*/false);
            break;
          }
        }
        if (site.applying) {
          return;  // FinishApply will answer the flush after the write.
        }
        site.dirty = true;
        site.push_timer.Stop();
        self->PushSite(id);
      },
      site.callbacks.GetWeakPtr(), id);
  base::RepeatingClosure barrier =
      base::BarrierClosure(origins.size(), std::move(push));
  for (const std::string& origin : origins) {
    indexeddb_->Flush({id.first, origin}, barrier);
  }
}

void SquishySyncService::OnSpaceMetadataSync(const base::DictValue& message) {
  auto parsed = v1::ParseSpaces(message);
  if (!parsed) {
    return;
  }
  auto& [version, spaces] = *parsed;
  bool rebound = false;
  for (const v1::SpaceMetadata& space : spaces) {
    const auto known = spaces_.find(space.space_id);
    if (known != spaces_.end() &&
        known->second.FindDouble("updatedAt").value_or(0) > space.updated_at) {
      continue;
    }
    spaces_[space.space_id] = v1::SpaceToJson(space);
    // Remote metadata can introduce a new Space, but it cannot override a
    // local binding or reattach a Space after its Identity was removed.
    if (!space.vault_id.empty() &&
        bindings_.try_emplace(space.context_id, space.vault_id).second) {
      WatchContext(space.context_id);
      rebound = true;
    }
    // A Space's id is its context id in the shell.
    MetadataObservers().Notify(profile_, MetadataEvent::kRemote,
                               base::DictValue()
                                   .Set("id", space.context_id)
                                   .Set("label", space.name)
                                   .Set("color", space.color));
  }
  spaces_version_ = std::max(spaces_version_, version);
  ScheduleStateWrite();
  if (rebound) {
    // The daemon already holds these bindings; only local routing changes.
    for (auto& [id, site] : sites_) {
      if (site.dirty && VaultOf(id.first)) {
        SchedulePush(id, kStorageDebounce);
      }
    }
  }
}

void SquishySyncService::PublishSpace(const base::DictValue& space,
                                        const std::string& mutation_id) {
  const std::string* id = space.FindString("id");
  const std::string* label = space.FindString("label");
  const std::string* color = space.FindString("color");
  if (shutting_down_ || !id || !IsSyncContextId(*id) || !label) {
    return;
  }
  v1::SpaceMetadata metadata;
  metadata.space_id = *id;
  metadata.context_id = *id;
  metadata.vault_id = VaultOf(*id).value_or(std::string());
  metadata.name = *label;
  metadata.color = color ? *color : std::string();
  if (const auto known = spaces_.find(*id); known != spaces_.end()) {
    if (const std::string* icon = known->second.FindString("icon")) {
      metadata.icon = *icon;
    }
  }
  metadata.updated_at = base::Time::Now().InMillisecondsFSinceUnixEpoch();
  spaces_[*id] = v1::SpaceToJson(metadata);
  ++spaces_version_;
  ScheduleStateWrite();
  if (!IsSyncReady()) {
    // Replayed by the shell after the next Welcome (kCaughtUp).
    return;
  }
  PublishSpaces();
  MetadataObservers().Notify(
      profile_, MetadataEvent::kAcknowledged,
      base::DictValue().Set("id", *id).Set("mutationId", mutation_id));
}

void SquishySyncService::PublishSpaces() {
  if (!IsSyncReady() || spaces_.empty()) {
    return;
  }
  base::ListValue spaces;
  for (const auto& [id, space] : spaces_) {
    if (const auto vault = VaultOf(id)) {
      spaces.Append(space.Clone().Set("vaultId", *vault));
    }
  }
  if (spaces.empty()) {
    return;
  }
  Send(v1::SpaceMetadataUpdate(spaces_version_, std::move(spaces)));
}

void SquishySyncService::OnCommandRequest(const base::DictValue& message) {
  const std::string* request_id = message.FindString("requestId");
  const std::string* method = message.FindString("method");
  if (!request_id) {
    return;
  }
  if (!method) {
    ReplyCommand(*request_id, base::unexpected(std::string("No method")));
    return;
  }
  base::DictValue params;
  if (const base::DictValue* given = message.FindDict("params")) {
    params = given->Clone();
  }
  // The companion chooses the identity. A caller-supplied parameter must
  // never redirect the request to a different storage partition.
  const std::string* vault = message.FindString("vaultId");
  const std::string* context = message.FindString("contextId");
  const std::vector<std::string> bound = vault ? ContextsOf(*vault)
                                               : std::vector<std::string>();
  if (!message.contains("contextId") && bound.size() == 1) {
    context = &bound.front();
  }
  if (!context || !std::ranges::contains(bound, *context) ||
      (params.contains("contextId") &&
       (!params.FindString("contextId") ||
        *params.FindString("contextId") != *context))) {
    ReplyCommand(*request_id, base::unexpected(
        std::string("No matching Space for this identity")));
    return;
  }
  params.Set("contextId", *context);
  WatchContext(*context);
  RunSyncCommand(profile_, *method, std::move(params),
                 base::BindOnce(&SquishySyncService::ReplyCommand,
                                weak_factory_.GetWeakPtr(), *request_id));
}

void SquishySyncService::ReplyCommand(
    std::string request_id,
    base::expected<base::Value, std::string> result) {
  Send(v1::CommandResponse(request_id, std::move(result)));
}

// Site bundles ---------------------------------------------------------------

SquishySyncService::SiteState& SquishySyncService::Site(const SiteId& id) {
  const auto [it, added] = sites_.try_emplace(id, this);
  if (added) {
    it->second.kept = local_sites_.contains(id.second);
  }
  return it->second;
}

void SquishySyncService::ProtectSite(const SiteId& id) {
  SiteState& site = Site(id);
  if (site.device_bound) {
    return;
  }
  site.device_bound = true;
  StopSyncing(id);
  SendProtectedSites();
}

bool SquishySyncService::StaysHere(const SiteId& id) const {
  if (local_sites_.contains(id.second)) {
    return true;
  }
  const auto site = sites_.find(id);
  return site != sites_.end() && site->second.device_bound;
}

void SquishySyncService::StopSyncing(const SiteId& id) {
  SiteState& site = Site(id);
  site.callbacks.InvalidateWeakPtrs();
  site.push_timer.Stop();
  site.apply_retry_timer.Stop();
  site.queued_update.reset();
  site.pushing.reset();
  site.dirty = false;
  site.applying.reset();
  site.apply_retries = 0;
  // Their answer is no longer listened for.
  for (const std::string& origin : std::exchange(site.idb_in_flight, {})) {
    indexeddb_->OnIndexedDbRejected(base::DictValue()
                                        .Set("contextId", id.first)
                                        .Set("origin", origin)
                                        .Set("message", "the site stays here"));
  }
  ScheduleStateWrite(/*immediate=*/true);
  AnswerFlushes(site, id, /*flushed=*/false);
}

void SquishySyncService::SetLocalSites(std::set<std::string> sites) {
  local_sites_ = std::move(sites);
  bool reported = false;
  for (auto& [id, site] : sites_) {
    if (local_sites_.contains(id.second)) {
      site.kept = true;
      StopSyncing(id);
    } else if (std::exchange(site.kept, false)) {
      // The daemon erased its copy and the files it named: offer the site
      // again, even unchanged.
      site.fingerprint.clear();
      site.native_idb.clear();
      site.opfs_manifests.clear();
      for (const std::string& origin : site.origins) {
        indexeddb_->OfferAgain({id.first, origin});
      }
      // An explicit choice. A sign-in tied to this device is found again.
      reported |= std::exchange(site.device_bound, false);
      site.dirty = VaultOf(id.first).has_value();
      SchedulePush(id, kStorageDebounce);
    }
  }
  if (reported) {
    SendProtectedSites();
  }
  ScheduleStateWrite();
}

void SquishySyncService::SendProtectedSites() {
  if (!IsSyncReady()) {
    return;
  }
  // ProtectedSites replaces this connection's entire set for a vault.
  std::map<std::string, std::set<std::string>> by_vault;
  for (const auto& [id, site] : sites_) {
    if (site.device_bound) {
      if (auto vault = VaultOf(id.first)) {
        by_vault[*vault].insert(id.second);
      }
    }
  }
  for (const auto& [vault, keys] : by_vault) {
    base::ListValue sites;
    for (const auto& key : keys) {
      sites.Append(key);
    }
    Send(base::DictValue()
             .Set("tag", "ProtectedSites")
             .Set("vaultId", vault)
             .Set("sites", std::move(sites)));
  }
}

void SquishySyncService::WatchContext(const std::string& context_id) {
  if (shutting_down_ || cookie_watchers_.contains(context_id) ||
      !GetSyncContextPartition(profile_, context_id)) {
    return;
  }
  cookie_watchers_[context_id] =
      std::make_unique<CookieWatcher>(*this, context_id);
  indexeddb_->Watch(context_id);
}

void SquishySyncService::MarkDirty(const SiteId& id, base::TimeDelta delay) {
  if (shutting_down_ || !VaultOf(id.first)) {
    return;
  }
  // A site that stays here is remembered too, so it is offered if it syncs
  // later.
  SiteState& site = Site(id);
  if (StaysHere(id)) {
    ScheduleStateWrite();
    return;
  }
  ++site.generation;
  if (!site.dirty) {
    site.dirty = true;
    ScheduleStateWrite(/*immediate=*/!IsSyncReady());
  }
  SchedulePush(id, delay);
}

void SquishySyncService::SchedulePush(const SiteId& id,
                                        base::TimeDelta delay) {
  SiteState& site = Site(id);
  if (site.push_timer.IsRunning() &&
      site.push_timer.GetCurrentDelay() <= delay) {
    return;
  }
  site.push_timer.Start(FROM_HERE, delay,
                        base::BindOnce(&SquishySyncService::PushSite,
                                       weak_factory_.GetWeakPtr(), id));
}

void SquishySyncService::PushSite(SiteId id) {
  SiteState& site = Site(id);
  if (StaysHere(id) || (site.apply_retries && !site.applying)) {
    AnswerFlushes(site, id, /*flushed=*/false);
    return;
  }
  if (!IsSyncReady() || site.pushing || site.applying) {
    // Pushed again by Welcome, SiteBundleApplied or FinishApply.
    return;
  }
  site.pushing = std::string();  // Reading: no second read or apply starts.
  ReadSite(id, base::BindOnce(&SquishySyncService::OnSiteRead,
                              site.callbacks.GetWeakPtr(), id, site.generation));
}

void SquishySyncService::ReadSite(const SiteId& id, SiteReadCallback done) {
  content::StoragePartition* partition =
      GetSyncContextPartition(profile_, id.first);
  if (!partition) {
    std::move(done).Run(std::nullopt);
    return;
  }
  auto [reply, dropped] = base::SplitOnceCallback(std::move(done));
  partition->GetCookieManagerForBrowserProcess()->GetAllCookies(
      mojo::WrapCallbackWithDropHandler(
          base::BindOnce(&SquishySyncService::OnSiteCookies,
                         Site(id).callbacks.GetWeakPtr(), id, std::move(reply)),
          base::BindOnce(std::move(dropped), std::nullopt)));
}

void SquishySyncService::OnSiteCookies(SiteId id,
                                       SiteReadCallback done,
                                       const net::CookieList& cookies) {
  net::CookieList site_cookies;
  for (const net::CanonicalCookie& cookie : cookies) {
    if (IsSyncableCookie(cookie) && v1::SiteKeyForCookie(cookie) == id.second) {
      site_cookies.push_back(cookie);
    }
  }
  const SiteState& site = Site(id);
  using Read =
      std::pair<std::string, base::expected<StorageItems, std::string>>;
  auto collect = base::BindOnce(
      [](base::WeakPtr<SquishySyncService> self, SiteId id,
         net::CookieList cookies, SiteReadCallback done,
         std::vector<Read> reads) {
        if (!self) {
          return;
        }
        SiteState& site = self->Site(id);
        std::vector<v1::OriginEntry> origins;
        for (auto& [origin, items] : reads) {
          v1::OriginEntry entry;
          entry.origin = origin;
          if (items.has_value()) {
            entry.local_storage = std::move(*items);
          } else {
            LOG(WARNING) << "Executor Browse sync: localStorage of " << origin
                         << " unreadable: " << items.error();
            std::move(done).Run(std::nullopt);
            return;
          }
          if (const auto idb = site.native_idb.find(origin);
              idb != site.native_idb.end()) {
            entry.native_indexed_db = idb->second.Clone();
          }
          if (const auto kept = site.passthrough.find(origin);
              kept != site.passthrough.end()) {
            entry.passthrough = kept->second.Clone();
          }
          origins.push_back(std::move(entry));
        }
        auto grouped =
            v1::GroupBySite(std::string(), cookies, std::move(origins));
        v1::SiteBundle bundle;
        if (auto it = grouped.find(id.second); it != grouped.end()) {
          bundle = std::move(it->second);
        }
        bundle.site_key = id.second;
        bundle.opfs_manifests = site.opfs_manifests.Clone();
        std::move(done).Run(std::move(bundle));
      },
      weak_factory_.GetWeakPtr(), id, std::move(site_cookies), std::move(done));
  auto barrier =
      base::BarrierCallback<Read>(site.origins.size(), std::move(collect));
  for (const std::string& origin : site.origins) {
    GetOriginStorage(
        profile_, id.first, *ParseStorageOrigin(origin),
        base::BindOnce(
            [](std::string origin, base::OnceCallback<void(Read)> reply,
               base::expected<StorageItems, std::string> items) {
              std::move(reply).Run(Read(std::move(origin), std::move(items)));
            },
            origin, barrier));
  }
}

void SquishySyncService::OnSiteRead(SiteId id,
                                    uint64_t generation,
                                    std::optional<v1::SiteBundle> read) {
  SiteState& site = Site(id);
  site.pushing.reset();
  if (!read) {
    AnswerFlushes(site, id, /*flushed=*/false);
    SchedulePush(id, kMaxBackoff);
    return;
  }
  v1::SiteBundle& bundle = *read;
  const std::optional<std::string> vault = VaultOf(id.first);
  if (generation != site.generation) {
    // A cookie event may have invalidated the jar during storage capture.
    PushSite(id);
    return;
  }
  if (site.needs_session_scopes && !site.queued_update) {
    // Hello requests a replay of all heads. A clean legacy profile needs
    // that replay before it can safely publish a partial cookie jar.
    AnswerFlushes(site, id, /*flushed=*/false);
    return;
  }
  site.needs_session_scopes = false;
  site.sessions.Capture(bundle);
  const std::string fingerprint = v1::BundleFingerprint(bundle);
  const bool unchanged = fingerprint == site.fingerprint ||
                         (site.epoch == 0 && IsEmptyBundle(bundle));
  if (!vault || !IsSyncReady() || unchanged) {
    if (unchanged || !vault) {
      site.dirty = false;
      // Nothing new: the daemon's version is this state already.
      for (const std::string& origin : std::exchange(site.idb_in_flight, {})) {
        indexeddb_->OnIndexedDbApplied(
            base::DictValue()
                .Set("contextId", id.first)
                .Set("origin", origin)
                .Set("revision", static_cast<double>(site.epoch)));
      }
      AnswerFlushes(site, id, /*flushed=*/vault.has_value());
    }
    ScheduleStateWrite();
    FinishApply(id);
    return;
  }
  if (!bundle.preserve_session_cookies.empty() && !can_preserve_sessions_) {
    LOG(WARNING) << "Executor Browse sync: update sq to preserve session cookies";
    site.dirty = true;
    AnswerFlushes(site, id, /*flushed=*/false);
    ScheduleStateWrite();
    return;
  }
  bundle.vault_id = *vault;
  site.pushing = fingerprint;
  site.dirty = false;
  Send(v1::SiteBundlePush(bundle, site.epoch, site.node_id));
  AnswerFlushes(site, id, /*flushed=*/true);
  ScheduleStateWrite();
}

void SquishySyncService::AnswerFlushes(SiteState& site,
                                         const SiteId& id,
                                         bool flushed) {
  const std::string vault = VaultOf(id.first).value_or(std::string());
  for (const std::string& request : std::exchange(site.flush_requests, {})) {
    Send(v1::FlushAck(request, vault, id.second, flushed));
  }
}

void SquishySyncService::ApplyBundle(const SiteId& id, v1::SiteBundle update) {
  SiteState& site = Site(id);
  site.push_timer.Stop();
  site.applying = std::make_shared<ApplyOutcome>();
  site.applying->bundle = std::move(update);
  WatchContext(id.first);
  ReadApplyCookies(id);
}

// Do not retry a stale snapshot over a login, even if a write or read failed.
// A later update is considered only after resolving the local change.
bool SquishySyncService::YieldToLocalEdit(const SiteId& id) {
  SiteState& site = Site(id);
  if (!site.dirty) {
    return false;
  }
  auto interrupted = std::move(site.applying);
  if (!site.queued_update && !interrupted->cookies_written) {
    // A preflight edit may turn out to be a no-op on the next read.
    site.queued_update = std::move(interrupted->bundle);
  }
  if (interrupted->failures || site.apply_retries) {
    // A failed write may have left partial state. As with exhausted
    // retries, wait for the daemon to replay before offering it.
    site.apply_retries = kMaxApplyRetries;
    AnswerFlushes(site, id, /*flushed=*/false);
    return true;
  }
  FinishApply(id);
  return true;
}

void SquishySyncService::ReadApplyCookies(const SiteId& id) {
  if (YieldToLocalEdit(id)) {
    return;
  }
  SiteState& site = Site(id);
  auto outcome = site.applying;
  auto* partition = GetSyncContextPartition(profile_, id.first);
  if (!partition || outcome->failures) {
    FailApply(id);
    return;
  }
  partition->GetCookieManagerForBrowserProcess()->GetAllCookies(
      mojo::WrapCallbackWithDropHandler(
          base::BindOnce(&SquishySyncService::OnApplyCookies,
                         site.callbacks.GetWeakPtr(), id),
          base::BindOnce(&SquishySyncService::FailApply,
                         site.callbacks.GetWeakPtr(), id)));
}

void SquishySyncService::OnApplyCookies(SiteId id, const net::CookieList& jar) {
  if (YieldToLocalEdit(id)) {
    return;
  }
  SiteState& site = Site(id);
  auto outcome = site.applying;
  auto* partition = GetSyncContextPartition(profile_, id.first);
  if (!partition) {
    FailApply(id);
    return;
  }
  if (outcome->cookies_written) {
    base::ListValue live;
    for (const auto& cookie : jar) {
      if (IsSyncableCookie(cookie) &&
          v1::SiteKeyForCookie(cookie) == id.second) {
        live.Append(v1::CookieToJson(cookie));
      }
    }
    if (!v1::ApplyCookiesMatch(outcome->bundle.cookies, live)) {
      MarkDirty(id, kCookieDebounce);
      YieldToLocalEdit(id);
      return;
    }
    ApplyOrigins(id, std::move(outcome));
    return;
  }
  std::vector<std::unique_ptr<net::CanonicalCookie>> cookies;
  for (const auto& json : outcome->bundle.cookies) {
    auto cookie = v1::CookieFromJson(json.GetDict());
    if (!cookie.has_value()) {
      FailApply(id);
      return;
    }
    cookies.push_back(std::move(*cookie));
  }
  auto* manager = partition->GetCookieManagerForBrowserProcess();
  const CookieApplyPlan plan =
      PlanCookieApply(jar, cookies, [&id](const net::CanonicalCookie& local) {
        return IsSyncableCookie(local) &&
               v1::SiteKeyForCookie(local) == id.second;
      });
  outcome->cookies_written = true;
  for (const auto& cookie : plan.removals) {
    outcome->removals.insert(KeyOfCookie(cookie));
  }
  auto done = base::BindOnce(&SquishySyncService::ReadApplyCookies,
                             site.callbacks.GetWeakPtr(), id);
  auto jar_done = base::BarrierClosure(
      plan.removals.size() + plan.writes.size(), std::move(done));
  auto reply = base::BindRepeating(&ApplyOutcome::Record, outcome, jar_done);
  for (const net::CanonicalCookie& local : plan.removals) {
    // Zero deletions can mean absent or changed. Replan from a fresh
    // jar on retry so an already absent cookie needs no further work.
    manager->DeleteCanonicalCookie(local,
                                   mojo::WrapCallbackWithDefaultInvokeIfNotRun(
                                       base::BindOnce(reply), false));
  }
  for (const net::CanonicalCookie* cookie : plan.writes) {
    manager->SetCanonicalCookie(
        *cookie, net::cookie_util::SimulatedCookieSource(*cookie, "https"),
        net::CookieOptions::MakeAllInclusive(),
        mojo::WrapCallbackWithDropHandler(
            base::BindOnce([](net::CookieAccessResult result) {
              return result.status.IsInclude();
            }).Then(reply),
            base::BindOnce(reply, false)));
  }
}

void SquishySyncService::ApplyOrigins(const SiteId& id,
                                      std::shared_ptr<ApplyOutcome> outcome) {
  SiteState& site = Site(id);
  const auto& bundle = outcome->bundle;
  // Keep every touched origin until all clears succeed. Otherwise a retry
  // (or a newer replacement) would forget a failed clear.
  auto cleared = site.origins;
  size_t buckets = 0;
  for (const auto& origin : bundle.origins) {
    cleared.erase(origin.origin);
    site.origins.insert(origin.origin);
    if (origin.native_indexed_db) {
      ++buckets;
    }
  }
  auto done = base::BarrierClosure(
      bundle.origins.size() + cleared.size() + buckets,
      base::BindOnce(&SquishySyncService::OnBundleApplied,
                     site.callbacks.GetWeakPtr(), id, outcome));
  auto write_done = base::BindRepeating(&ApplyOutcome::Record, outcome, done);
  auto storage_done = [](std::string origin,
                         base::RepeatingCallback<void(bool)> reply,
                         base::expected<void, std::string> result) {
    if (!result.has_value()) {
      LOG(WARNING) << "Executor Browse sync: localStorage of " << origin
                   << " not applied: " << result.error();
    }
    reply.Run(result.has_value());
  };
  for (const auto& origin : bundle.origins) {
    SetOriginStorage(profile_, id.first, *ParseStorageOrigin(origin.origin),
                     origin.local_storage,
                     base::BindOnce(storage_done, origin.origin, write_done));
    if (origin.native_indexed_db) {
      indexeddb_->OnIndexedDbSync(
          base::DictValue()
              .Set("contextId", id.first)
              .Set("origin", origin.origin)
              .Set("files",
                   origin.native_indexed_db->FindList("files")->Clone())
              .Set("revision",
                   static_cast<double>(std::max<int64_t>(bundle.epoch, 1))),
          write_done);
    }
  }
  for (const auto& origin : cleared) {
    SetOriginStorage(profile_, id.first, *ParseStorageOrigin(origin), {},
                     base::BindOnce(storage_done, origin, write_done));
  }
}

void SquishySyncService::FailApply(const SiteId& id) {
  SiteState& site = Site(id);
  auto outcome = site.applying;
  if (!outcome->failures) {
    ++outcome->failures;
  }
  if (YieldToLocalEdit(id)) {
    return;
  }
  site.applying.reset();
  LOG(WARNING) << "Executor Browse sync: " << outcome->failures
               << " failed operations applying epoch " << outcome->bundle.epoch;
  if (site.queued_update &&
      Supersedes(*site.queued_update, outcome->bundle.epoch,
                 outcome->bundle.node_id)) {
    site.apply_retries = 0;
    FinishApply(id);
    return;
  }
  site.queued_update = std::move(outcome->bundle);
  AnswerFlushes(site, id, /*flushed=*/false);
  if (site.apply_retries < kMaxApplyRetries) {
    const auto delay = base::Seconds(1 << site.apply_retries);
    ++site.apply_retries;
    site.apply_retry_timer.Start(
        FROM_HERE, delay,
        base::BindOnce(&SquishySyncService::FinishApply,
                       site.callbacks.GetWeakPtr(), id));
  }
}

void SquishySyncService::OnBundleApplied(
    SiteId id,
    std::shared_ptr<ApplyOutcome> outcome) {
  if (YieldToLocalEdit(id)) {
    return;
  }
  if (outcome->failures) {
    FailApply(id);
    return;
  }
  SiteState& site = Site(id);
  site.origins.clear();
  site.native_idb.clear();
  site.passthrough.clear();
  for (const auto& origin : outcome->bundle.origins) {
    site.origins.insert(origin.origin);
    if (origin.native_indexed_db) {
      site.native_idb[origin.origin] = origin.native_indexed_db->Clone();
    }
    if (!origin.passthrough.empty()) {
      site.passthrough[origin.origin] = origin.passthrough.Clone();
    }
  }
  site.opfs_manifests = outcome->bundle.opfs_manifests.Clone();
  // Commit the version and the normalized echo guard together.
  ReadSite(id,
           base::BindOnce(&SquishySyncService::OnApplyReadBack,
                          site.callbacks.GetWeakPtr(), id, std::move(outcome)));
}

namespace {

bool OriginStorageMatches(const v1::SiteBundle& expected,
                          const v1::SiteBundle& actual) {
  std::map<std::string, const StorageItems*> actual_origins;
  for (const v1::OriginEntry& origin : actual.origins) {
    actual_origins[origin.origin] = &origin.local_storage;
  }
  for (const v1::OriginEntry& origin : expected.origins) {
    const auto it = actual_origins.find(origin.origin);
    if (it == actual_origins.end()) {
      if (!origin.local_storage.empty()) {
        return false;
      }
      continue;
    }
    if (*it->second != origin.local_storage) {
      return false;
    }
  }
  return true;
}

}  // namespace

void SquishySyncService::OnApplyReadBack(SiteId id,
                                         std::shared_ptr<ApplyOutcome> outcome,
                                         std::optional<v1::SiteBundle> read) {
  if (read && !v1::ApplyCookiesMatch(outcome->bundle.cookies, read->cookies)) {
    MarkDirty(id, kCookieDebounce);
  }
  if (YieldToLocalEdit(id)) {
    return;
  }
  if (!read || !OriginStorageMatches(outcome->bundle, *read)) {
    FailApply(id);
    return;
  }
  SiteState& site = Site(id);
  site.epoch = outcome->bundle.epoch;
  site.node_id = std::move(outcome->bundle.node_id);
  site.needs_session_scopes = false;
  site.sessions = {};
  site.sessions.Capture(*read);
  site.fingerprint = v1::BundleFingerprint(*read);
  site.applying.reset();
  site.apply_retries = 0;
  site.dirty = false;
  ScheduleStateWrite();
  FinishApply(id);
}

void SquishySyncService::FinishApply(const SiteId& id) {
  SiteState& site = Site(id);
  if (StaysHere(id) || site.pushing || site.applying) {
    return;
  }
  if (site.dirty) {
    if (site.apply_retries) {
      // A local edit during retry backoff invalidates the failed restore.
      AnswerFlushes(site, id, /*flushed=*/false);
      return;
    }
    SchedulePush(
        id, site.flush_requests.empty() ? kStorageDebounce : base::TimeDelta());
    return;
  }
  if (site.queued_update) {
    v1::SiteBundle update = std::move(*site.queued_update);
    site.queued_update.reset();
    if (Supersedes(update, site.epoch, site.node_id)) {
      ApplyBundle(id, std::move(update));
      return;
    }
  }
  if (!site.flush_requests.empty()) {
    // A FlushRequest that came during the apply or push still gets its ack.
    site.dirty = true;
    SchedulePush(id, base::TimeDelta());
  }
}

// Origins of open tabs -------------------------------------------------------

bool SquishySyncService::ShouldTrackBrowser(BrowserWindowInterface* browser) {
  return browser->GetProfile() == profile_;
}

void SquishySyncService::OnTabStripModelChanged(
    TabStripModel* tab_strip_model,
    const TabStripModelChange& change,
    const TabStripSelectionChange& selection) {
  if (shutting_down_) {
    return;
  }
  auto track = [this](content::WebContents* contents) {
    if (contents && !tab_origins_.contains(contents)) {
      tab_origins_[contents] = std::make_unique<TabOrigin>(*this, contents);
    }
  };
  if (change.type() == TabStripModelChange::kInserted) {
    for (const auto& tab : change.GetInsert()->contents) {
      track(tab.contents);
    }
  } else if (change.type() == TabStripModelChange::kRemoved) {
    for (const auto& tab : change.GetRemove()->contents) {
      tab_origins_.erase(tab.contents);
    }
  } else if (change.type() == TabStripModelChange::kReplaced) {
    const auto& replacement = *change.GetReplace();
    track(replacement.new_contents);
    tab_origins_.erase(replacement.old_contents);
  }
}

void SquishySyncService::OpenOrigin(const OriginKey& key) {
  if (++open_origins_[key] != 1 || !VaultOf(key.first)) {
    return;
  }
  WatchOrigin(key);
}

void SquishySyncService::WatchOrigin(const OriginKey& key) {
  storage_watchers_[key] = std::make_unique<StorageWatcher>(*this, key);
  const auto parsed = ParseStorageOrigin(key.second);
  if (!parsed.has_value()) {
    return;
  }
  const SiteId id{key.first, v1::SiteKeyForOrigin(*parsed)};
  SiteState& site = Site(id);
  const bool known = site.origins.insert(key.second).second == false;
  if (site.epoch == 0 && !known) {
    // Data from before sync: offered once the daemon had its say.
    indexeddb_->OnLeaseGranted(key);
    MarkDirty(id, kSeedDelay);
  }
}

void SquishySyncService::CloseOrigin(const OriginKey& key) {
  const auto it = open_origins_.find(key);
  if (it == open_origins_.end() || --it->second != 0) {
    return;
  }
  open_origins_.erase(it);
  storage_watchers_.erase(key);
  const auto parsed = ParseStorageOrigin(key.second);
  if (!parsed.has_value() || !VaultOf(key.first)) {
    return;
  }
  // The last tab of the origin closed: its IndexedDB connections are gone,
  // so a snapshot can run now, and pending edits go out without debounce.
  indexeddb_->Flush(key, base::DoNothing());
  const SiteId id{key.first, v1::SiteKeyForOrigin(*parsed)};
  if (Site(id).dirty) {
    SchedulePush(id, base::TimeDelta());
  }
}

void SquishySyncService::StorageChanged(const OriginKey& key) {
  const auto parsed = ParseStorageOrigin(key.second);
  if (!parsed.has_value()) {
    return;
  }
  const SiteId id{key.first, v1::SiteKeyForOrigin(*parsed)};
  // StorageWatcher only forwards writes with a renderer source. A site that
  // stays here is remembered too, so it is complete if it syncs later.
  Site(id).origins.insert(key.second);
  MarkDirty(id, kStorageDebounce);
}

void SquishySyncService::CookieChanged(const std::string& context_id,
                                         const net::CanonicalCookie& cookie,
                                         bool removed) {
  const SiteId id{context_id, v1::SiteKeyForCookie(cookie)};
  const auto it = sites_.find(id);
  if (it != sites_.end()) {
    if (it->second.device_bound) {
      return;
    }
    // Suppress only the browser writes we issued. During preflight even
    // browser-originated changes are local edits.
    const auto& apply = it->second.applying;
    if (apply && apply->cookies_written &&
        (removed ? apply->removals.erase(KeyOfCookie(cookie)) != 0
                 : cookie.SourceType() == net::CookieSourceType::kOther)) {
      return;
    }
    if (removed && !cookie.IsPersistent()) {
      it->second.needs_session_scopes = false;
    }
    it->second.sessions.Changed(cookie, removed);
    ScheduleStateWrite(/*immediate=*/removed);
  }
  MarkDirty(id, kCookieDebounce);
}

// History --------------------------------------------------------------------

bool SquishySyncService::Accepted(std::string_view capability) const {
  return accepted_capabilities_.contains(std::string(capability));
}

std::string SquishySyncService::NextRequestId() {
  // Zero-padded, so in_flight_ iterates in the order deltas were sent.
  const std::string count = base::NumberToString(++request_counter_);
  return base::StrCat(
      {"native-items-", std::string(20 - std::min<size_t>(count.size(), 20), '0'),
       count});
}

void SquishySyncService::SetCursor(const std::string& vault_id,
                                   const char* kind,
                                   int64_t cursor) {
  base::DictValue* cursors = cursors_.EnsureDict(vault_id);
  if (cursor > Integer(*cursors, kind)) {
    cursors->Set(kind, static_cast<double>(cursor));
  }
}

void SquishySyncService::PruneItemState() {
  std::set<std::string> bound;
  for (const auto& [context_id, vault] : bindings_) {
    if (!vault.empty()) {
      bound.insert(vault);
    }
  }
  std::erase_if(vault_history_, [&bound](const auto& entry) {
    return !bound.contains(entry.first);
  });
  std::erase_if(in_flight_, [&bound](const auto& entry) {
    return !bound.contains(entry.second.vault_id);
  });
  std::vector<std::string> stale;
  for (const auto [vault, cursors] : cursors_) {
    if (!bound.contains(vault)) {
      stale.push_back(vault);
    }
  }
  for (const std::string& vault : stale) {
    cursors_.Remove(vault);
  }
}

void SquishySyncService::OnItemsReply(const v1::ItemsReply& reply) {
  const auto it = in_flight_.find(reply.request_id);
  if (it == in_flight_.end()) {
    return;
  }
  InFlight batch = std::move(it->second);
  in_flight_.erase(it);
  // A batch refused as invalid would be refused again: it is not retried.
  const bool settled = reply.ok || reply.code == "invalid_message";
  if (!reply.ok) {
    LOG(WARNING) << "Executor Browse sync: the daemon refused " << batch.history.size()
                 << " visits and " << batch.bookmarks.size()
                 << " bookmarks: " << reply.code;
  }
  if (const auto vault = vault_history_.find(batch.vault_id);
      vault != vault_history_.end()) {
    for (const auto& [url, seq] : batch.history) {
      const auto change = vault->second.pending.find(url);
      if (change == vault->second.pending.end() || change->second.seq != seq) {
        // Changed again since: the newer change is still to be sent.
        continue;
      }
      if (settled) {
        vault->second.pending.erase(change);
      } else {
        change->second.in_flight = false;
      }
    }
  }
  if (settled) {
    for (auto& [id, digest] : batch.bookmarks) {
      if (digest) {
        bookmarks_synced_[id] = std::move(*digest);
      } else {
        bookmarks_synced_.erase(id);
      }
    }
  }
  ScheduleStateWrite();
}

std::optional<std::string> SquishySyncService::AttributableContext(
    content::WebContents* contents,
    content::RenderFrameHost* frame) const {
  if (!contents || contents->GetBrowserContext() != profile_.get()) {
    return std::nullopt;
  }
  if (!frame) {
    frame = contents->GetPrimaryMainFrame();
  }
  // A tab of no Space (a guest or app partition) also reports no context
  // id: only the profile's own partition is the default Space.
  const std::string context_id = ContextOfContents(contents);
  content::StoragePartition* partition =
      GetSyncContextPartition(profile_, context_id);
  if (!frame || !partition || frame->GetStoragePartition() != partition) {
    return std::nullopt;
  }
  return context_id;
}

void SquishySyncService::RecordNavigation(
    content::WebContents* contents,
    content::NavigationHandle* navigation) {
  // HistoryTabHelper::DidFinishNavigation() records exactly these, at the
  // last committed entry's timestamp.
  if (shutting_down_ || !navigation->HasCommitted() ||
      !navigation->IsInPrimaryMainFrame() ||
      !navigation->ShouldUpdateHistory()) {
    return;
  }
  content::NavigationEntry* entry =
      contents->GetController().GetLastCommittedEntry();
  if (!entry || entry->GetTimestamp().is_null()) {
    return;
  }
  const base::TimeTicks now = base::TimeTicks::Now();
  std::erase_if(visit_sources_, [now](const auto& source) {
    return source.second.expires < now;
  });
  while (visit_sources_.size() >= kMaxVisitSources) {
    visit_sources_.erase(visit_sources_.begin());
  }
  const std::string context_id =
      AttributableContext(contents, navigation->GetRenderFrameHost())
          .value_or(std::string());
  auto [it, added] = visit_sources_.try_emplace(entry->GetTimestamp());
  VisitSource& source = it->second;
  if (!added && source.context_id != context_id) {
    // Two Spaces at one instant: the visit could be either one's.
    source.context_id.clear();
    return;
  }
  source.context_id = context_id;
  for (const GURL& url : navigation->GetRedirectChain()) {
    source.urls.insert(url.spec());
  }
  source.urls.insert(navigation->GetURL().spec());
  source.urls.insert(entry->GetVirtualURL().spec());
  source.url = contents->GetLastCommittedURL().spec();
  source.urls.insert(source.url);
  source.title = v1::CleanItemText(base::UTF16ToUTF8(entry->GetTitle()));
  source.expires = now + kVisitSourceTtl;
}

void SquishySyncService::RecordTitle(content::WebContents* contents,
                                     content::NavigationEntry* entry) {
  // The tab's own title, never the history row's: a row is shared by every
  // Space that visited the URL.
  if (shutting_down_ || !entry || entry->GetTitle().empty()) {
    return;
  }
  const auto it = visit_sources_.find(entry->GetTimestamp());
  if (it == visit_sources_.end()) {
    return;
  }
  VisitSource& source = it->second;
  std::string title = v1::CleanItemText(base::UTF16ToUTF8(entry->GetTitle()));
  if (source.context_id.empty() || title.empty() || title == source.title ||
      source.title_updates >= kMaxTitleUpdates ||
      AttributableContext(contents, nullptr) != source.context_id) {
    return;
  }
  ++source.title_updates;
  source.title = title;
  if (!source.vault_id) {
    // OnURLVisited() takes it.
    return;
  }
  const auto vault = vault_history_.find(*source.vault_id);
  if (vault == vault_history_.end() || ContextsOf(*source.vault_id).empty()) {
    return;
  }
  const double visited_at = it->first.InMillisecondsFSinceUnixEpoch();
  const auto known = vault->second.known.find(source.url);
  const auto pending = vault->second.pending.find(source.url);
  if (known == vault->second.known.end() ||
      (pending != vault->second.pending.end() &&
       (pending->second.deleted ||
        pending->second.item.last_visit_time != visited_at))) {
    // Deleted since, or visited again: this title is not the latest news.
    return;
  }
  QueueHistory(*source.vault_id,
               {source.url, std::move(title), visited_at,
                std::max<int64_t>(known->second, 1)},
               /*deleted=*/false);
}

void SquishySyncService::QueueHistory(const std::string& vault_id,
                                      v1::HistoryItem item,
                                      bool deleted,
                                      base::TimeDelta hold) {
  VaultHistory& vault = vault_history_[vault_id];
  HistoryChange& change = vault.pending[item.url];
  if (!deleted && item.title.empty() && !change.deleted) {
    // An empty title would replace the one the vault has.
    item.title = change.item.title;
  }
  change.item = std::move(item);
  change.deleted = deleted;
  change.hlc = NowHlc();
  change.seq = ++item_seq_;
  change.in_flight = false;
  change.hold_until =
      hold.is_zero() ? base::TimeTicks() : base::TimeTicks::Now() + hold;
  ScheduleStateWrite(/*immediate=*/!IsSyncReady());
  ScheduleHistoryFlush(kHistoryDebounce);
}

void SquishySyncService::ScheduleHistoryFlush(base::TimeDelta delay) {
  const base::TimeTicks at = base::TimeTicks::Now() + delay;
  if (history_flush_timer_.IsRunning() &&
      history_flush_timer_.desired_run_time() <= at) {
    return;
  }
  history_flush_timer_.Start(FROM_HERE, delay, this,
                             &SquishySyncService::FlushHistoryDeltas);
}

void SquishySyncService::OnURLVisited(
    history::HistoryService* history_service,
    const history::VisitedURLInfo& visited_url_info) {
  const GURL& url = visited_url_info.url_row.url();
  if (shutting_down_ || !state_loaded_ || !v1::IsSyncableItemUrl(url) ||
      visited_url_info.visit_row.source == history::SOURCE_SYNCED ||
      !ui::PageTransitionIsMainFrame(visited_url_info.visit_row.transition)) {
    return;
  }
  const base::Time time = visited_url_info.visit_row.visit_time;
  const auto it = visit_sources_.find(time);
  if (it == visit_sources_.end() || it->second.context_id.empty() ||
      !it->second.urls.contains(url.spec())) {
    // No tab of a Space accounts for this visit: it belongs to no Identity.
    return;
  }
  VisitSource& source = it->second;
  // An unbound or detached Space syncs nothing, and never falls back to
  // another Space's Identity.
  const std::optional<std::string> vault_id = VaultOf(source.context_id);
  if (!vault_id) {
    return;
  }
  const bool shown = url.spec() == source.url;
  if (shown) {
    source.vault_id = *vault_id;
  }
  VaultHistory& vault = vault_history_[*vault_id];
  // Visits counted per Identity: the history row counts every Space's.
  const int64_t count = ++vault.known[url.spec()];
  remote_deletions_.erase(url.spec());
  const bool needs_title = shown && source.title.empty();
  QueueHistory(*vault_id,
               {url.spec(), shown ? source.title : std::string(),
                time.InMillisecondsFSinceUnixEpoch(), count},
               /*deleted=*/false,
               needs_title ? kTitleWait : base::TimeDelta());
}

void SquishySyncService::OnHistoryDeletions(
    history::HistoryService* history_service,
    const history::DeletionInfo& deletion_info) {
  if (shutting_down_ || !state_loaded_) {
    return;
  }
  const double now = NowMs();
  if (deletion_info.IsAllHistory()) {
    // Every URL each Identity shares with this browser is deleted there.
    for (auto& [vault_id, vault] : vault_history_) {
      std::set<std::string> urls;
      for (const auto& [url, count] : vault.known) {
        urls.insert(url);
      }
      for (const auto& [url, change] : vault.pending) {
        if (!change.deleted) {
          urls.insert(url);
        }
      }
      vault.known.clear();
      for (const std::string& url : urls) {
        QueueHistory(vault_id, {url, std::string(), now, 0},
                     /*deleted=*/true);
      }
    }
    return;
  }
  if (deletion_info.is_from_expiration()) {
    // Chromium forgot old visits; the Identities keep theirs.
    for (const history::URLRow& row : deletion_info.deleted_rows()) {
      for (auto& [vault_id, vault] : vault_history_) {
        vault.known.erase(row.url().spec());
      }
    }
    ScheduleStateWrite();
    return;
  }
  const base::TimeTicks ticks = base::TimeTicks::Now();
  for (const history::URLRow& row : deletion_info.deleted_rows()) {
    const std::string url = row.url().spec();
    if (!v1::IsSyncableItemUrl(row.url())) {
      continue;
    }
    if (const auto guard = remote_deletions_.find(url);
        guard != remote_deletions_.end() && guard->second >= ticks) {
      // The daemon's own deletion.
      continue;
    }
    // Only the Identities that know the URL hear of its deletion.
    for (auto& [vault_id, vault] : vault_history_) {
      const auto pending = vault.pending.find(url);
      const bool queued =
          pending != vault.pending.end() && !pending->second.deleted;
      if (vault.known.erase(url) > 0 || queued) {
        QueueHistory(vault_id, {url, std::string(), now, 0},
                     /*deleted=*/true);
      }
    }
  }
}

void SquishySyncService::HistoryServiceBeingDeleted(
    history::HistoryService* history_service) {
  history_tasks_.TryCancelAll();
  history_observation_.Reset();
  history_ = nullptr;
}

void SquishySyncService::FlushHistoryDeltas() {
  if (!IsSyncReady() || !Accepted(kHistoryCapability)) {
    return;
  }
  const base::TimeTicks now = base::TimeTicks::Now();
  std::optional<base::TimeTicks> next;
  for (auto& [vault_id, vault] : vault_history_) {
    if (ContextsOf(vault_id).empty()) {
      continue;
    }
    base::ListValue upserts;
    base::ListValue deletes;
    InFlight batch;
    auto send = [&] {
      if (upserts.empty() && deletes.empty()) {
        return;
      }
      const std::string request = NextRequestId();
      Send(v1::HistoryDelta(vault_id, request,
                            std::exchange(upserts, base::ListValue()),
                            std::exchange(deletes, base::ListValue())));
      batch.vault_id = vault_id;
      in_flight_[request] = std::exchange(batch, InFlight());
    };
    for (auto& [url, change] : vault.pending) {
      if (change.in_flight) {
        continue;
      }
      if (!change.deleted && change.hold_until > now) {
        next = next ? std::min(*next, change.hold_until) : change.hold_until;
        continue;
      }
      if (change.deleted) {
        deletes.Append(v1::ItemTombstone(url, change.hlc));
      } else {
        upserts.Append(v1::HistoryUpsert(change.item, change.hlc));
      }
      change.in_flight = true;
      batch.history.emplace_back(url, change.seq);
      if (upserts.size() + deletes.size() >= v1::kMaxItemsPerDelta) {
        send();
      }
    }
    send();
  }
  if (next) {
    ScheduleHistoryFlush(*next - now);
  }
  ScheduleStateWrite();
}

void SquishySyncService::OnHistorySync(v1::ItemsSync sync) {
  if (ContextsOf(sync.vault_id).empty() || !history_) {
    return;
  }
  VaultHistory& vault = vault_history_[sync.vault_id];
  const base::TimeTicks ticks = base::TimeTicks::Now();
  std::erase_if(remote_deletions_,
                [ticks](const auto& entry) { return entry.second < ticks; });
  std::vector<RemoteVisit> added;
  std::map<std::string, double> deleted;
  for (v1::HistoryItem& item : sync.history) {
    if (const auto mine = vault.pending.find(item.url);
        mine != vault.pending.end() && mine->second.deleted) {
      if (mine->second.item.last_visit_time >= item.last_visit_time) {
        // Deleted here after that visit.
        continue;
      }
      // Visited there since: this deletion must not remove that visit.
      vault.pending.erase(mine);
    }
    int64_t& count = vault.known[item.url];
    count = std::max({count, item.visit_count, int64_t{1}});
    added.push_back({GURL(item.url), base::UTF8ToUTF16(item.title),
                     base::Time::FromMillisecondsSinceUnixEpoch(
                         item.last_visit_time)});
  }
  const double now = NowMs();
  for (const v1::ItemDelete& gone : sync.deletes) {
    const double at = gone.updated_at > 0 ? gone.updated_at : now;
    if (const auto mine = vault.pending.find(gone.id);
        mine != vault.pending.end()) {
      if (!mine->second.deleted && mine->second.item.last_visit_time > at) {
        // Visited here since: the visit is sent and wins.
        continue;
      }
      vault.pending.erase(mine);
    }
    vault.known.erase(gone.id);
    // Chromium has one history for every Space: the row stays while another
    // bound Identity still has the URL.
    const bool elsewhere =
        std::ranges::any_of(vault_history_, [&](const auto& other) {
          return other.first != sync.vault_id &&
                 !ContextsOf(other.first).empty() &&
                 other.second.known.contains(gone.id);
        });
    if (!elsewhere) {
      remote_deletions_.insert_or_assign(gone.id, ticks + kEchoGuardTtl);
      deleted.insert_or_assign(gone.id, at);
    }
  }
  ScheduleStateWrite();
  if (added.empty() && deleted.empty()) {
    OnHistoryApplied(sync.vault_id, sync.cursor);
    return;
  }
  // The cursor advances once the visits are in the history database.
  history_->ScheduleDBTask(
      FROM_HERE,
      std::make_unique<ApplyHistoryTask>(
          std::move(added), std::move(deleted),
          base::BindOnce(&SquishySyncService::OnHistoryApplied,
                         weak_factory_.GetWeakPtr(), sync.vault_id,
                         sync.cursor)),
      &history_tasks_);
}

void SquishySyncService::OnHistoryApplied(std::string vault_id,
                                          std::optional<int64_t> cursor) {
  if (!cursor || ContextsOf(vault_id).empty()) {
    return;
  }
  SetCursor(vault_id, kHistoryCursor, *cursor);
  ScheduleStateWrite();
}

// Bookmarks ------------------------------------------------------------------

void SquishySyncService::BookmarkModelChanged() {
  if (shutting_down_ || applying_remote_bookmarks_ || !bookmarks_ ||
      !bookmarks_->loaded()) {
    return;
  }
  bookmarks_changed_at_ = NowMs();
  ScheduleStateWrite(/*immediate=*/!IsSyncReady());
  ScheduleBookmarksFlush();
}

void SquishySyncService::ScheduleBookmarksFlush() {
  if (!bookmarks_flush_timer_.IsRunning()) {
    bookmarks_flush_timer_.Start(FROM_HERE, kBookmarksDebounce, this,
                                 &SquishySyncService::FlushBookmarks);
  }
}

void SquishySyncService::BookmarkModelLoaded(bool ids_reassigned) {
  for (v1::ItemsSync& sync : std::exchange(pending_remote_bookmarks_, {})) {
    OnBookmarksSync(std::move(sync));
  }
  FlushBookmarks();
}

void SquishySyncService::BookmarkModelBeingDeleted() {
  bookmarks_observation_.Reset();
  bookmarks_ = nullptr;
}

void SquishySyncService::ResetBookmarkState() {
  bookmarks_synced_.clear();
  for (auto& [request, batch] : in_flight_) {
    batch.bookmarks.clear();
  }
  pending_remote_bookmarks_.clear();
  bookmarks_caught_up_ = false;
  for (auto [vault, cursors] : cursors_) {
    if (cursors.is_dict()) {
      cursors.GetDict().Remove(kBookmarksCursor);
    }
  }
}

void SquishySyncService::ForgetInFlightBookmark(const std::string& id) {
  for (auto& [request, batch] : in_flight_) {
    batch.bookmarks.erase(id);
  }
}

void SquishySyncService::FlushBookmarks() {
  const std::optional<std::string> vault = VaultOf(kDefaultContextId);
  if (!bookmarks_ || !bookmarks_->loaded() || !IsSyncReady() || !vault ||
      !Accepted(kBookmarksCapability) || !bookmarks_caught_up_) {
    return;
  }
  // What the daemon has, or will have once the deltas on their way land.
  std::map<std::string, std::string> known = bookmarks_synced_;
  for (const auto& [request, batch] : in_flight_) {
    for (const auto& [id, digest] : batch.bookmarks) {
      if (digest) {
        known[id] = *digest;
      } else {
        known.erase(id);
      }
    }
  }
  std::map<std::string, v1::BookmarkItem> current;
  for (auto& [id, local] : CollectBookmarks(*bookmarks_)) {
    current.emplace(id, std::move(local.item));
  }
  const v1::BookmarkChanges changes = v1::DiffBookmarks(known, current);
  if (changes.upserts.empty() && changes.deletes.empty()) {
    return;
  }
  const int64_t hlc = bookmarks_changed_at_ > 0
                          ? static_cast<int64_t>(bookmarks_changed_at_)
                          : NowHlc();
  base::ListValue upserts;
  base::ListValue deletes;
  InFlight batch;
  auto send = [&] {
    if (upserts.empty() && deletes.empty()) {
      return;
    }
    const std::string request = NextRequestId();
    Send(v1::BookmarksDelta(*vault, request,
                            std::exchange(upserts, base::ListValue()),
                            std::exchange(deletes, base::ListValue())));
    batch.vault_id = *vault;
    in_flight_[request] = std::exchange(batch, InFlight());
  };
  for (const std::string& id : changes.upserts) {
    const v1::BookmarkItem& item = current.at(id);
    upserts.Append(v1::BookmarkUpsert(item, hlc));
    batch.bookmarks[id] = v1::BookmarkDigest(item);
    if (upserts.size() + deletes.size() >= v1::kMaxItemsPerDelta) {
      send();
    }
  }
  for (const std::string& id : changes.deletes) {
    // The same id the daemon and every other client know the item by.
    deletes.Append(v1::ItemTombstone(id, hlc));
    batch.bookmarks[id] = std::nullopt;
    if (upserts.size() + deletes.size() >= v1::kMaxItemsPerDelta) {
      send();
    }
  }
  send();
}

void SquishySyncService::OnBookmarksSync(v1::ItemsSync sync) {
  // The bookmark tree is the default Space's: another Identity's bookmarks
  // never enter it.
  const std::optional<std::string> vault = VaultOf(kDefaultContextId);
  if (!vault || *vault != sync.vault_id || !bookmarks_) {
    return;
  }
  if (!bookmarks_->loaded()) {
    pending_remote_bookmarks_.push_back(std::move(sync));
    return;
  }
  ApplyBookmarksSync(std::move(sync));
}

void SquishySyncService::ApplyBookmarksSync(v1::ItemsSync sync) {
  // Ids the daemon has from this browser, or will have.
  std::set<std::string> offered;
  for (const auto& [id, digest] : bookmarks_synced_) {
    offered.insert(id);
  }
  for (const auto& [request, batch] : in_flight_) {
    for (const auto& [id, digest] : batch.bookmarks) {
      offered.insert(id);
    }
  }
  applying_remote_bookmarks_ = true;
  const std::vector<std::string> applied = ApplyRemoteBookmarks(
      *bookmarks_, sync.bookmarks, sync.deletes, std::move(offered),
      bookmarks_changed_at_, bookmarks_synced_);
  applying_remote_bookmarks_ = false;
  // A delta still on its way would record an older state as the daemon's.
  for (const std::string& id : applied) {
    ForgetInFlightBookmark(id);
  }
  // Written now, not after the model's save delay: the cursor below records
  // these items as applied.
  bookmarks_->CommitPendingWrite();
  if (sync.cursor) {
    SetCursor(sync.vault_id, kBookmarksCursor, *sync.cursor);
  }
  ScheduleStateWrite();
  if (!sync.more) {
    bookmarks_caught_up_ = true;
    ScheduleBookmarksFlush();
  }
}

}  // namespace squishy_sync
