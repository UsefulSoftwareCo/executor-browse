// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_EXECUTOR_SQUISHY_SYNC_PROTOCOL_H_
#define CHROME_BROWSER_EXECUTOR_SQUISHY_SYNC_PROTOCOL_H_

#include <cstdint>
#include <map>
#include <memory>
#include <optional>
#include <set>
#include <string>
#include <string_view>
#include <vector>

#include "base/types/expected.h"
#include "base/values.h"
#include "chrome/browser/executor/squishy_sync/context_storage.h"
#include "net/cookies/canonical_cookie.h"
#include "url/gurl.h"

namespace net {
class HttpResponseHeaders;
}

// The Squishy unified local protocol, version 1 (docs/unification-contract.md
// in squishy): what the native client says to the local `sq` daemon over
// GET /v1/client/ws. Tagged JSON envelopes ("tag"), additive capabilities.
// Pure functions only, so the wire format is unit tested without a browser.
namespace squishy_sync::v1 {

inline constexpr int kProtocolVersion = 1;
inline constexpr char kClientKind[] = "native";
inline constexpr char kClientSocketPath[] = "/v1/client/ws";
inline constexpr char kDefaultVaultId[] = "personal";

// Mandatory core capabilities, then the closed additive ones this client
// implements.
inline constexpr const char* kCapabilities[] = {
    "site-bundles",  "flush",       "apply-bundle", "bookmarks",
    "history",       "multi-vault", "native-idb",   "executor-commands",
    "space-metadata", "session-cookie-preservation"};

// Message tags.
namespace tags {
inline constexpr char kHello[] = "Hello";
inline constexpr char kWelcome[] = "Welcome";
inline constexpr char kSiteBundlePush[] = "SiteBundlePush";
inline constexpr char kSiteBundleApplied[] = "SiteBundleApplied";
inline constexpr char kSiteBundleUpdate[] = "SiteBundleUpdate";
inline constexpr char kSiteConflictDetected[] = "SiteConflictDetected";
inline constexpr char kFlushRequest[] = "FlushRequest";
inline constexpr char kFlushAck[] = "FlushAck";
inline constexpr char kBookmarksDelta[] = "BookmarksDelta";
inline constexpr char kBookmarksSync[] = "BookmarksSync";
inline constexpr char kHistoryDelta[] = "HistoryDelta";
inline constexpr char kHistorySync[] = "HistorySync";
inline constexpr char kSpaceMetadataUpdate[] = "SpaceMetadataUpdate";
inline constexpr char kSpaceMetadataSync[] = "SpaceMetadataSync";
inline constexpr char kAgentAccessChanged[] = "AgentAccessChanged";
inline constexpr char kLocalSites[] = "LocalSites";
inline constexpr char kCommandRequest[] = "CommandRequest";
inline constexpr char kCommandResponse[] = "CommandResponse";
}  // namespace tags

// A vault id or site key as the daemon accepts it in a path or a key:
// [A-Za-z0-9._:-], 1..128.
bool IsValidVaultId(std::string_view id);

// The unit of consistency's site: the registrable domain (eTLD+1, private
// registries included) of `host`, lowercased and without a leading dot. Hosts
// without one (IP literals, localhost, a bare public suffix) are their own
// site.
std::string SiteKeyForHost(std::string_view host);
std::string SiteKeyForOrigin(const url::Origin& origin);
std::string SiteKeyForCookie(const net::CanonicalCookie& cookie);

// Google uses these response headers alongside Chromium's standard DBSC events.
bool IsGoogleBoundSessionResponse(const GURL& response_url,
                                  const net::HttpResponseHeaders* headers);

// The client socket of a configured daemon URL: http(s) maps to ws(s) and an
// empty or "/" path becomes /v1/client/ws. When `token` is non-empty it is
// also passed as ?token= (the daemon accepts either it or the Authorization
// header on the upgrade). Invalid URL: an empty GURL.
GURL ClientSocketUrl(const GURL& configured, std::string_view token);

// Encode client frames with integer wire fields for epochs and timestamps.
std::optional<std::string> EncodeClientMessage(const base::DictValue& message);

struct VaultBinding {
  std::string context_id;
  std::string vault_id;
  std::string instance_id = {};
  friend bool operator==(const VaultBinding&, const VaultBinding&) = default;
};

// Client → daemon Hello. `cursors` (ItemCursors()) is omitted when empty.
base::DictValue Hello(std::string_view client_id,
                      std::string_view device_name,
                      const std::vector<VaultBinding>& bindings,
                      const base::DictValue& cursors);

// The Hello `cursors` of the bound vaults: { vaultId: { "bookmarks" | "history":
// integer HLC } }, the `cursor` of the last HistorySync / BookmarksSync this
// client applied. Anything else in `saved` is dropped.
base::DictValue ItemCursors(const base::DictValue& saved,
                            const std::vector<VaultBinding>& bindings);

// Cookies in the daemon's shape (chrome.cookies.Cookie, as squishy's
// SyncedCookie): expirationDate in seconds, sameSite in lower case, domain
// with a leading dot unless hostOnly. Partitioned cookies are not synced.
base::DictValue CookieToJson(const net::CanonicalCookie& cookie);
base::expected<std::unique_ptr<net::CanonicalCookie>, std::string>
CookieFromJson(const base::DictValue& json);

// One origin of a site bundle. `native_indexed_db` is this client's
// content-addressed IndexedDB manifest ({storageKey, files}, files as
// indexeddb_sync.h IndexedDbFile, blobs over /v1/blobs). `passthrough` keeps
// fields other clients wrote that this one cannot apply natively (the
// extension's JSON "indexedDb" dump, "opfs"): a push never drops them.
struct OriginEntry {
  OriginEntry();
  OriginEntry(OriginEntry&&);
  OriginEntry& operator=(OriginEntry&&);
  ~OriginEntry();
  OriginEntry Clone() const;

  std::string origin;
  StorageItems local_storage;
  std::optional<base::DictValue> native_indexed_db;
  base::DictValue passthrough;
};

// What one (vaultId, siteKey) holds: never item-merged with another device's.
struct SiteBundle {
  SiteBundle();
  SiteBundle(SiteBundle&&);
  SiteBundle& operator=(SiteBundle&&);
  ~SiteBundle();
  SiteBundle Clone() const;

  std::string vault_id;
  std::string site_key;
  int64_t epoch = 0;
  std::string node_id;
  // CookieToJson() dicts.
  base::ListValue cookies;
  // Push only. Scopes that vanished across browser restart.
  base::ListValue preserve_session_cookies;
  std::vector<OriginEntry> origins;
  base::ListValue opfs_manifests;
};

// A restore may replace origin storage only while the site still has exactly
// the staged cookies. Expired entries need not be present.
bool ApplyCookiesMatch(const base::ListValue& expected,
                       const base::ListValue& actual);

// Only scope hashes survive shutdown. On startup every saved session is
// potentially missing until seen in a snapshot or a cookie change event.
class SessionCookieScopes {
 public:
  void Load(const base::ListValue& scopes);
  void LoadBase(const SiteBundle& bundle);
  base::ListValue Save() const;
  void Changed(const net::CanonicalCookie& cookie, bool removed);
  void Capture(SiteBundle& bundle);

 private:
  void Observe(const SiteBundle& bundle);

  std::set<std::string> saved_;
  std::set<std::string> unseen_;
};

// Groups `cookies` (syncable ones only) and `origins` (http(s) only) of one
// vault into bundles by site key. A site with only cookies or only storage
// still gets a bundle.
std::map<std::string, SiteBundle> GroupBySite(std::string_view vault_id,
                                              const net::CookieList& cookies,
                                              std::vector<OriginEntry> origins);

// An order-independent digest of the bundle's content (cookies, origins,
// OPFS), not of its version: equal state reads back to equal fingerprints,
// which is the echo guard for applied bundles.
std::string BundleFingerprint(const SiteBundle& bundle);

// Client → daemon messages.
base::DictValue SiteBundlePush(const SiteBundle& bundle,
                               int64_t base_epoch,
                               std::string_view base_node_id);
base::DictValue FlushAck(std::string_view request_id,
                         std::string_view vault_id,
                         std::string_view site_key,
                         bool flushed);
base::DictValue CommandResponse(
    std::string_view request_id,
    base::expected<base::Value, std::string> result);
base::DictValue SpaceMetadataUpdate(int64_t version, base::ListValue spaces);

// History and bookmarks are item-level last-writer-wins collections in the
// daemon (src/items.rs), in the shape the extension sends (extension/items.js):
//
//   HistoryDelta   { vaultId, requestId, upserts: [HistoryUpsert()],
//                    deletes: [ItemTombstone()] }
//   BookmarksDelta { vaultId, requestId, upserts: [BookmarkUpsert()],
//                    deletes: [ItemTombstone()] }
//
// answered by Ack { for, requestId } or Error { code, requestId }. A history
// item's id is its URL. Other devices' changes come as HistorySync /
// BookmarksSync (ParseItemsSync()).
inline constexpr size_t kMaxItemsPerDelta = 500;
// The daemon's limits (src/items.rs validate_*), in bytes.
inline constexpr size_t kMaxItemTextBytes = 4096;
inline constexpr size_t kMaxItemUrlBytes = 8192;
inline constexpr size_t kMaxItemIdBytes = 200;
// A bookmark's `folder` is the path of folder titles from its permanent root
// ("Bookmarks bar / Work"), as items.js builds it.
inline constexpr char kFolderSeparator[] = " / ";

// items.js cleanText(): each run of C0/C1 control characters becomes one
// space, then the text is trimmed and cut to `max_bytes` at a UTF-8 boundary.
std::string CleanItemText(std::string_view text,
                          size_t max_bytes = kMaxItemTextBytes);
// True for local sq takeover live-view URLs (http(s)://loopback/v1/takeover/*),
// which carry a private session token in their #fragment and must never sync or
// be exposed to agent commands.
bool IsTakeoverUrl(const GURL& url);
// An http(s) URL the daemon accepts as an item (items.js validItemUrl()).
bool IsSyncableItemUrl(const GURL& url);
bool IsValidItemId(std::string_view id);

struct HistoryItem {
  std::string url;
  std::string title;
  // Milliseconds since the Unix epoch.
  double last_visit_time = 0;
  int64_t visit_count = 0;
  friend bool operator==(const HistoryItem&, const HistoryItem&) = default;
};

struct BookmarkItem {
  std::string id;
  std::string title;
  std::string url;
  std::string folder;
  friend bool operator==(const BookmarkItem&, const BookmarkItem&) = default;
};

struct ItemDelete {
  // A bookmark id or a history URL.
  std::string id;
  // The daemon's HLC of the deletion (milliseconds); 0 when it sent none.
  double updated_at = 0;
};

// `hlc` is when this client made the change (milliseconds).
base::DictValue HistoryUpsert(const HistoryItem& item, int64_t hlc);
base::DictValue BookmarkUpsert(const BookmarkItem& item, int64_t hlc);
base::DictValue ItemTombstone(std::string_view id, int64_t hlc);
base::DictValue HistoryDelta(std::string_view vault_id,
                             std::string_view request_id,
                             base::ListValue upserts,
                             base::ListValue deletes);
base::DictValue BookmarksDelta(std::string_view vault_id,
                               std::string_view request_id,
                               base::ListValue upserts,
                               base::ListValue deletes);

// Folder paths.
std::string JoinFolderPath(const std::vector<std::string>& titles);
std::vector<std::string> SplitFolderPath(std::string_view folder);

// The permanent folders, in the order local titles are passed below.
enum class BookmarkRoot { kBookmarkBar = 0, kOther = 1, kMobile = 2 };
// The root the first path segment names: the local title of a permanent
// folder or another browser's or platform's name for it, in any case.
std::optional<BookmarkRoot> MatchBookmarkRoot(
    std::string_view segment,
    const std::vector<std::string>& local_titles);

// A digest of what a bookmark item holds (title, URL and folder).
std::string BookmarkDigest(const BookmarkItem& item);

struct BookmarkChanges {
  BookmarkChanges();
  BookmarkChanges(BookmarkChanges&&);
  BookmarkChanges& operator=(BookmarkChanges&&);
  ~BookmarkChanges();
  std::vector<std::string> upserts;
  std::vector<std::string> deletes;
};
// What `current` changed since `synced` (item id -> BookmarkDigest()): items
// that are new or differ, and the ids of items that are gone.
BookmarkChanges DiffBookmarks(
    const std::map<std::string, std::string>& synced,
    const std::map<std::string, BookmarkItem>& current);

// Daemon → client messages.
struct Welcome {
  Welcome();
  Welcome(Welcome&&);
  Welcome& operator=(Welcome&&);
  ~Welcome();
  int protocol_version = 0;
  std::string node_id;
  std::string device_name;
  std::vector<std::string> vault_ids;
  base::DictValue vault_instances;
  std::vector<std::string> accepted_capabilities;
  // Sites whose sign-in the person keeps on this device.
  std::set<std::string> local_sites;
};
std::optional<Welcome> ParseWelcome(const base::DictValue& message);

// The site keys in `list`. Anything else in it is dropped.
std::set<std::string> ParseSiteKeys(const base::ListValue* list);

// SiteBundleUpdate (and the payload of anything else carrying a bundle).
// Invalid cookies or origins make the whole bundle invalid: a partial apply
// would mix two sessions. A nameless cookie with a value is valid.
std::optional<SiteBundle> ParseSiteBundle(const base::DictValue& message);

struct SiteBundleApplied {
  std::string vault_id;
  std::string site_key;
  int64_t epoch = 0;
  std::string node_id;
  std::optional<std::string> conflict_id;
};
std::optional<SiteBundleApplied> ParseSiteBundleApplied(
    const base::DictValue& message);

struct FlushRequest {
  std::string request_id;
  std::string vault_id;
  std::string site_key;
};
std::optional<FlushRequest> ParseFlushRequest(const base::DictValue& message);

// A bookmark another device wrote, with the daemon's HLC of that write.
struct SyncedBookmark {
  BookmarkItem item;
  double updated_at = 0;
};

// HistorySync / BookmarksSync { vaultId, cursor, full, more, items, deletes }.
// Items the daemon would refuse from a client are skipped, as are bookmark
// folders and bookmarks of other than http(s) URLs.
struct ItemsSync {
  ItemsSync();
  ItemsSync(ItemsSync&&);
  ItemsSync& operator=(ItemsSync&&);
  ~ItemsSync();
  bool is_bookmarks = false;
  std::string vault_id;
  std::optional<int64_t> cursor;
  bool full = false;
  bool more = false;
  std::vector<HistoryItem> history;
  std::vector<SyncedBookmark> bookmarks;
  std::vector<ItemDelete> deletes;
};
std::optional<ItemsSync> ParseItemsSync(const base::DictValue& message);

// The daemon's answer to a HistoryDelta or BookmarksDelta: an Ack, or an
// Error that carries the delta's requestId.
struct ItemsReply {
  std::string request_id;
  bool ok = false;
  std::string code;
};
std::optional<ItemsReply> ParseItemsReply(const base::DictValue& message);

struct SpaceMetadata {
  std::string space_id;
  std::string context_id;
  std::string vault_id;
  std::string name;
  std::string icon;
  std::string color;
  double updated_at = 0;
};
base::DictValue SpaceToJson(const SpaceMetadata& space);
// SpaceMetadataSync / SpaceMetadataUpdate. Invalid entries are skipped.
std::optional<std::pair<int64_t, std::vector<SpaceMetadata>>> ParseSpaces(
    const base::DictValue& message);

}  // namespace squishy_sync::v1

#endif  // CHROME_BROWSER_EXECUTOR_SQUISHY_SYNC_PROTOCOL_H_
