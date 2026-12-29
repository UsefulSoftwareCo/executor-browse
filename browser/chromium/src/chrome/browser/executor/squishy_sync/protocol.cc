// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/executor/squishy_sync/protocol.h"

#include <algorithm>
#include <cmath>
#include <utility>

#include "base/json/json_writer.h"
#include "base/strings/strcat.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_split.h"
#include "base/strings/string_util.h"
#include "base/strings/utf_string_conversions.h"
#include "base/time/time.h"
#include "chrome/browser/executor/squishy_sync/sync_cookies.h"
#include "crypto/hash.h"
#include "net/base/registry_controlled_domains/registry_controlled_domain.h"
#include "net/base/url_util.h"
#include "net/http/http_response_headers.h"
#include "url/origin.h"
#include "url/url_constants.h"

namespace squishy_sync::v1 {

namespace {

// Bounds a hostile or corrupt daemon message before it reaches the stores.
constexpr size_t kMaxCookiesPerBundle = 3300;
constexpr size_t kMaxOriginsPerBundle = 512;

std::string Lower(std::string_view text) {
  return base::ToLowerASCII(text);
}

int64_t Integer(const base::DictValue& dict, std::string_view key) {
  const std::optional<double> value = dict.FindDouble(key);
  if (!value || !std::isfinite(*value) || *value < 0) {
    return 0;
  }
  return static_cast<int64_t>(*value);
}

// The fields of an origin entry this client reads natively.
bool IsNativeOriginField(std::string_view key) {
  return key == "origin" || key == "localStorage" || key == "nativeIndexedDb";
}

base::DictValue OriginToJson(const OriginEntry& entry) {
  base::DictValue json = entry.passthrough.Clone();
  json.Set("origin", entry.origin);
  base::DictValue items;
  for (const auto& [key, value] : entry.local_storage) {
    items.Set(key, value);
  }
  json.Set("localStorage", std::move(items));
  if (entry.native_indexed_db) {
    json.Set("nativeIndexedDb", entry.native_indexed_db->Clone());
  }
  return json;
}

std::optional<OriginEntry> OriginFromJson(const base::Value& value) {
  const base::DictValue* json = value.GetIfDict();
  const std::string* origin = json ? json->FindString("origin") : nullptr;
  if (!origin) {
    return std::nullopt;
  }
  const auto parsed = ParseStorageOrigin(*origin);
  if (!parsed.has_value()) {
    return std::nullopt;
  }
  OriginEntry entry;
  entry.origin = parsed->Serialize();
  if (const base::Value* items = json->Find("localStorage")) {
    if (!items->is_dict()) {
      return std::nullopt;
    }
    for (const auto [key, item] : items->GetDict()) {
      if (!item.is_string()) {
        return std::nullopt;
      }
      entry.local_storage.emplace(key, item.GetString());
    }
  }
  if (const base::Value* idb = json->Find("nativeIndexedDb")) {
    if (!idb->is_dict() || !idb->GetDict().FindList("files")) {
      return std::nullopt;
    }
    entry.native_indexed_db = idb->GetDict().Clone();
  }
  for (const auto [key, field] : *json) {
    if (!IsNativeOriginField(key)) {
      entry.passthrough.Set(key, field.Clone());
    }
  }
  return entry;
}

std::string CookieSortKey(const base::Value& cookie) {
  const base::DictValue& dict = cookie.GetDict();
  auto field = [&dict](std::string_view key) {
    const std::string* value = dict.FindString(key);
    return value ? *value : std::string();
  };
  return base::StrCat({BareCookieDomain(field("domain")), "\n", field("path"),
                       "\n", field("name"), "\n",
                       dict.FindBool("hostOnly").value_or(false) ? "0" : "1"});
}

// Match the extension's digest(cookieKey(c)). Canonical cookie fields
// contain no control characters. Escape quotes and backslashes as in
// JSON.stringify, without a JSON writer's optional HTML escaping.
std::string ScopeHash(const CookieKey& key) {
  std::string text = base::StrCat(
      {key.domain, "\n", key.path, "\n", key.name, "\n\n",
       key.domain_scoped ? "false" : "true"});
  base::ReplaceSubstringsAfterOffset(&text, 0, "\\", "\\\\");
  base::ReplaceSubstringsAfterOffset(&text, 0, "\"", "\\\"");
  base::ReplaceSubstringsAfterOffset(&text, 0, "\n", "\\n");
  return base::HexEncodeLower(crypto::hash::Sha256(
      base::StrCat({"\"", text, "\""})));
}

base::ListValue ScopeList(const std::set<std::string>& scopes) {
  base::ListValue list;
  for (const auto& scope : scopes) {
    list.Append(scope);
  }
  return list;
}

}  // namespace

bool IsValidVaultId(std::string_view id) {
  return !id.empty() && id.size() <= 128 && std::ranges::all_of(id, [](char c) {
    return base::IsAsciiAlphaNumeric(c) || c == '.' || c == '_' || c == ':' ||
           c == '-';
  });
}

std::string SiteKeyForHost(std::string_view host) {
  std::string bare = Lower(host);
  while (!bare.empty() && bare.front() == '.') {
    bare.erase(bare.begin());
  }
  if (bare.size() > 2 && bare.front() == '[' && bare.back() == ']') {
    // An IPv6 literal is its own site.
    return bare;
  }
  const std::string registrable =
      net::registry_controlled_domains::GetDomainAndRegistry(
          bare, net::registry_controlled_domains::INCLUDE_PRIVATE_REGISTRIES);
  return registrable.empty() ? bare : registrable;
}

std::string SiteKeyForOrigin(const url::Origin& origin) {
  return SiteKeyForHost(origin.host());
}

std::string SiteKeyForCookie(const net::CanonicalCookie& cookie) {
  return SiteKeyForHost(cookie.DomainWithoutDot());
}

bool IsGoogleBoundSessionResponse(const GURL& response_url,
                                  const net::HttpResponseHeaders* headers) {
  return headers && response_url.SchemeIs(url::kHttpsScheme) &&
         response_url.DomainIs("google.com") &&
         (headers->HasHeader("Sec-Session-Google-Registration-List") ||
          headers->HasHeader("Sec-Session-Google-Challenge"));
}

GURL ClientSocketUrl(const GURL& configured, std::string_view token) {
  std::string scheme;
  if (configured.SchemeIs(url::kHttpScheme) ||
      configured.SchemeIs(url::kWsScheme)) {
    scheme = url::kWsScheme;
  } else if (configured.SchemeIs(url::kHttpsScheme) ||
             configured.SchemeIs(url::kWssScheme)) {
    scheme = url::kWssScheme;
  }
  if (!configured.is_valid() || scheme.empty() || !configured.has_host() ||
      configured.has_username() || configured.has_password()) {
    return GURL();
  }
  GURL::Replacements replacements;
  replacements.SetSchemeStr(scheme);
  const std::string path = configured.path().empty() || configured.path() == "/"
                               ? std::string(kClientSocketPath)
                               : std::string(configured.path());
  replacements.SetPathStr(path);
  replacements.ClearRef();
  GURL url = configured.ReplaceComponents(replacements);
  if (!token.empty()) {
    url = net::AppendOrReplaceQueryParameter(url, "token", token);
  }
  return url;
}

std::optional<std::string> EncodeClientMessage(const base::DictValue& message) {
  // Chromium stores large integers as doubles. The daemon requires integer
  // JSON tokens for versions and timestamps and rejects 3.0 for an epoch.
  return base::WriteJsonWithOptions(message,
                                    base::OPTIONS_OMIT_DOUBLE_TYPE_PRESERVATION);
}

base::DictValue Hello(std::string_view client_id,
                      std::string_view device_name,
                      const std::vector<VaultBinding>& bindings,
                      const base::DictValue& cursors) {
  base::ListValue capabilities;
  for (const char* capability : kCapabilities) {
    capabilities.Append(capability);
  }
  base::ListValue vault_bindings;
  for (const VaultBinding& binding : bindings) {
    base::DictValue item;
    item.Set("contextId", binding.context_id);
    item.Set("vaultId", binding.vault_id);
    if (!binding.instance_id.empty()) {
      item.Set("instanceId", binding.instance_id);
    }
    vault_bindings.Append(std::move(item));
  }
  auto hello = base::DictValue()
                   .Set("tag", tags::kHello)
                   .Set("protocolVersion", kProtocolVersion)
                   .Set("clientId", client_id)
                   .Set("clientKind", kClientKind)
                   .Set("deviceName", device_name)
                   .Set("capabilities", std::move(capabilities))
                   .Set("vaultBindings", std::move(vault_bindings));
  if (!cursors.empty()) {
    hello.Set("cursors", cursors.Clone());
  }
  return hello;
}

base::DictValue CookieToJson(const net::CanonicalCookie& cookie) {
  base::DictValue json;
  json.Set("name", cookie.Name());
  json.Set("value", cookie.Value());
  const std::string host = BareCookieDomain(cookie.Domain());
  const bool host_only = cookie.IsHostCookie();
  json.Set("domain", host_only ? host : "." + host);
  json.Set("path", cookie.Path());
  json.Set("secure", cookie.SecureAttribute());
  json.Set("httpOnly", cookie.IsHttpOnly());
  json.Set("hostOnly", host_only);
  switch (cookie.SameSite()) {
    case net::CookieSameSite::STRICT_MODE:
      json.Set("sameSite", "strict");
      break;
    case net::CookieSameSite::LAX_MODE:
      json.Set("sameSite", "lax");
      break;
    case net::CookieSameSite::NO_RESTRICTION:
      json.Set("sameSite", "no_restriction");
      break;
    case net::CookieSameSite::UNSPECIFIED:
      json.Set("sameSite", "unspecified");
      break;
  }
  json.Set("session", !cookie.IsPersistent());
  if (cookie.IsPersistent()) {
    // Whole seconds, as chrome.cookies reports them after a round trip.
    json.Set("expirationDate",
             std::floor(cookie.ExpiryDate().InSecondsFSinceUnixEpoch()));
  }
  return json;
}

base::expected<std::unique_ptr<net::CanonicalCookie>, std::string>
CookieFromJson(const base::DictValue& json) {
  // Translate to the legacy hub shape that sync_cookies.h validates.
  base::DictValue legacy;
  for (const char* key : {"name", "value", "path"}) {
    if (const std::string* value = json.FindString(key)) {
      legacy.Set(key, *value);
    }
  }
  if (const std::string* domain = json.FindString("domain")) {
    legacy.Set("domain", BareCookieDomain(*domain));
  }
  for (const char* key : {"secure", "httpOnly", "hostOnly"}) {
    if (std::optional<bool> value = json.FindBool(key)) {
      legacy.Set(key, *value);
    }
  }
  if (const std::string* same_site = json.FindString("sameSite")) {
    const std::string mode = Lower(*same_site);
    if (mode == "strict") {
      legacy.Set("sameSite", "Strict");
    } else if (mode == "lax") {
      legacy.Set("sameSite", "Lax");
    } else if (mode == "no_restriction" || mode == "none") {
      legacy.Set("sameSite", "None");
    }
  }
  if (json.Find("partitionKey") && !json.Find("partitionKey")->is_none()) {
    return base::unexpected(std::string("Partitioned cookies are not synced"));
  }
  const bool session = json.FindBool("session").value_or(false);
  if (std::optional<double> seconds = json.FindDouble("expirationDate");
      seconds && !session) {
    if (!std::isfinite(*seconds)) {
      return base::unexpected(std::string("Invalid cookie expirationDate"));
    }
    legacy.Set("expires", *seconds * 1000);
  }
  return squishy_sync::CookieFromJson(legacy);
}

OriginEntry::OriginEntry() = default;
OriginEntry::OriginEntry(OriginEntry&&) = default;
OriginEntry& OriginEntry::operator=(OriginEntry&&) = default;
OriginEntry::~OriginEntry() = default;
OriginEntry OriginEntry::Clone() const {
  OriginEntry copy;
  copy.origin = origin;
  copy.local_storage = local_storage;
  if (native_indexed_db) {
    copy.native_indexed_db = native_indexed_db->Clone();
  }
  copy.passthrough = passthrough.Clone();
  return copy;
}

SiteBundle::SiteBundle() = default;
SiteBundle::SiteBundle(SiteBundle&&) = default;
SiteBundle& SiteBundle::operator=(SiteBundle&&) = default;
SiteBundle::~SiteBundle() = default;
SiteBundle SiteBundle::Clone() const {
  SiteBundle copy;
  copy.vault_id = vault_id;
  copy.site_key = site_key;
  copy.epoch = epoch;
  copy.node_id = node_id;
  copy.cookies = cookies.Clone();
  copy.preserve_session_cookies = preserve_session_cookies.Clone();
  for (const OriginEntry& origin : origins) {
    copy.origins.push_back(origin.Clone());
  }
  copy.opfs_manifests = opfs_manifests.Clone();
  return copy;
}

void SessionCookieScopes::Load(const base::ListValue& scopes) {
  saved_.clear();
  for (const auto& value : scopes) {
    if (value.is_string() && value.GetString().size() == 64 &&
        std::ranges::all_of(value.GetString(), base::IsHexDigit<char>)) {
      saved_.insert(value.GetString());
    }
  }
  unseen_ = saved_;
}

void SessionCookieScopes::LoadBase(const SiteBundle& bundle) {
  unseen_.clear();
  Observe(bundle);
  unseen_ = saved_;
}

base::ListValue SessionCookieScopes::Save() const {
  return ScopeList(saved_);
}

void SessionCookieScopes::Changed(const net::CanonicalCookie& cookie,
                                  bool removed) {
  const std::string scope = ScopeHash(KeyOfCookie(cookie));
  unseen_.erase(scope);
  if (removed || cookie.IsPersistent()) {
    saved_.erase(scope);
  } else {
    saved_.insert(scope);
  }
}

void SessionCookieScopes::Observe(const SiteBundle& bundle) {
  saved_.clear();
  for (const auto& value : bundle.cookies) {
    const auto& cookie = value.GetDict();
    const std::string scope = ScopeHash(CookieKeyFromJson(cookie).value());
    unseen_.erase(scope);
    if (cookie.FindBool("session").value_or(false)) {
      saved_.insert(scope);
    }
  }
  saved_.insert(unseen_.begin(), unseen_.end());
}

void SessionCookieScopes::Capture(SiteBundle& bundle) {
  Observe(bundle);
  bundle.preserve_session_cookies = ScopeList(unseen_);
}

std::map<std::string, SiteBundle> GroupBySite(
    std::string_view vault_id,
    const net::CookieList& cookies,
    std::vector<OriginEntry> origins) {
  std::map<std::string, SiteBundle> sites;
  auto bundle = [&](const std::string& site_key) -> SiteBundle& {
    SiteBundle& entry = sites[site_key];
    entry.vault_id = std::string(vault_id);
    entry.site_key = site_key;
    return entry;
  };
  for (const net::CanonicalCookie& cookie : cookies) {
    if (!IsSyncableCookie(cookie)) {
      continue;
    }
    bundle(SiteKeyForCookie(cookie)).cookies.Append(CookieToJson(cookie));
  }
  for (OriginEntry& origin : origins) {
    const auto parsed = ParseStorageOrigin(origin.origin);
    if (!parsed.has_value()) {
      continue;
    }
    bundle(SiteKeyForOrigin(*parsed)).origins.push_back(std::move(origin));
  }
  return sites;
}

bool ApplyCookiesMatch(const base::ListValue& expected,
                       const base::ListValue& actual) {
  const double now = base::Time::Now().InSecondsFSinceUnixEpoch();
  // ParseSiteBundle and the live read both use CookieToJson. Compare the
  // normalized attributes as well as values, independent of jar ordering.
  std::map<CookieKey, const base::DictValue*> remaining;
  for (const auto& entry : expected) {
    const auto& cookie = entry.GetDict();
    const auto expiry = cookie.FindDouble("expirationDate");
    if (!cookie.FindBool("session").value_or(false) && expiry &&
        *expiry <= now) {
      continue;
    }
    auto key = CookieKeyFromJson(cookie);
    if (!key || !remaining.emplace(*key, &cookie).second) {
      return false;
    }
  }
  for (const auto& entry : actual) {
    const auto& cookie = entry.GetDict();
    auto key = CookieKeyFromJson(cookie);
    auto it = key ? remaining.find(*key) : remaining.end();
    if (it == remaining.end() || cookie != *it->second) {
      return false;
    }
    remaining.erase(it);
  }
  return remaining.empty();
}

std::string BundleFingerprint(const SiteBundle& bundle) {
  std::vector<const base::Value*> cookies;
  for (const base::Value& cookie : bundle.cookies) {
    if (cookie.is_dict()) {
      cookies.push_back(&cookie);
    }
  }
  std::ranges::sort(cookies, {}, [](const base::Value* cookie) {
    return CookieSortKey(*cookie);
  });
  base::ListValue sorted_cookies;
  for (const base::Value* cookie : cookies) {
    sorted_cookies.Append(cookie->Clone());
  }
  std::vector<const OriginEntry*> origins;
  for (const OriginEntry& origin : bundle.origins) {
    origins.push_back(&origin);
  }
  std::ranges::sort(origins, {}, &OriginEntry::origin);
  base::ListValue sorted_origins;
  for (const OriginEntry* origin : origins) {
    sorted_origins.Append(OriginToJson(*origin));
  }
  // Removing a preserved scope changes the snapshot even with an empty jar.
  for (const auto& scope : bundle.preserve_session_cookies) {
    sorted_cookies.Append(scope.Clone());
  }
  // base::DictValue keeps its keys sorted, so the JSON is canonical.
  const std::string json =
      base::WriteJson(base::DictValue()
                          .Set("cookies", std::move(sorted_cookies))
                          .Set("origins", std::move(sorted_origins))
                          .Set("opfs", bundle.opfs_manifests.Clone()))
          .value_or(std::string());
  return base::HexEncodeLower(crypto::hash::Sha256(json));
}

base::DictValue SiteBundlePush(const SiteBundle& bundle,
                               int64_t base_epoch,
                               std::string_view base_node_id) {
  base::ListValue origins;
  for (const OriginEntry& origin : bundle.origins) {
    origins.Append(OriginToJson(origin));
  }
  base::DictValue push;
  if (!bundle.preserve_session_cookies.empty()) {
    push.Set("preserveSessionCookies", bundle.preserve_session_cookies.Clone());
  }
  return std::move(push)
      .Set("tag", tags::kSiteBundlePush)
      .Set("vaultId", bundle.vault_id)
      .Set("siteKey", bundle.site_key)
      .Set("baseEpoch", static_cast<double>(base_epoch))
      .Set("baseNodeId", base_node_id)
      .Set("cookies", bundle.cookies.Clone())
      .Set("origins", std::move(origins))
      .Set("opfsManifests", bundle.opfs_manifests.Clone());
}

base::DictValue FlushAck(std::string_view request_id,
                         std::string_view vault_id,
                         std::string_view site_key,
                         bool flushed) {
  return base::DictValue()
      .Set("tag", tags::kFlushAck)
      .Set("requestId", request_id)
      .Set("vaultId", vault_id)
      .Set("siteKey", site_key)
      .Set("flushed", flushed);
}

base::DictValue CommandResponse(
    std::string_view request_id,
    base::expected<base::Value, std::string> result) {
  auto response = base::DictValue()
                      .Set("tag", tags::kCommandResponse)
                      .Set("requestId", request_id)
                      .Set("ok", result.has_value());
  if (result.has_value()) {
    response.Set("result", std::move(*result));
  } else {
    response.Set("error", std::move(result.error()));
  }
  return response;
}

base::DictValue ItemCursors(const base::DictValue& saved,
                            const std::vector<VaultBinding>& bindings) {
  base::DictValue cursors;
  for (const VaultBinding& binding : bindings) {
    const base::DictValue* vault = saved.FindDict(binding.vault_id);
    if (!vault || cursors.contains(binding.vault_id)) {
      continue;
    }
    base::DictValue kinds;
    for (const char* kind : {"bookmarks", "history"}) {
      const std::optional<double> cursor = vault->FindDouble(kind);
      if (cursor && std::isfinite(*cursor) && *cursor > 0) {
        kinds.Set(kind, std::floor(*cursor));
      }
    }
    if (!kinds.empty()) {
      cursors.Set(binding.vault_id, std::move(kinds));
    }
  }
  return cursors;
}

std::string CleanItemText(std::string_view text, size_t max_bytes) {
  const std::u16string wide = base::UTF8ToUTF16(text);
  std::u16string cleaned;
  cleaned.reserve(wide.size());
  bool in_control = false;
  for (const char16_t c : wide) {
    const bool control = c <= 0x1f || (c >= 0x7f && c <= 0x9f);
    if (control) {
      if (!in_control) {
        cleaned.push_back(u' ');
      }
      in_control = true;
      continue;
    }
    in_control = false;
    cleaned.push_back(c);
  }
  std::string result = base::UTF16ToUTF8(
      base::TrimString(cleaned, u"﻿" + std::u16string(base::kWhitespaceUTF16),
                       base::TRIM_ALL));
  if (result.size() > max_bytes) {
    base::TruncateUTF8ToByteSize(result, max_bytes, &result);
  }
  return result;
}

bool IsTakeoverUrl(const GURL& url) {
  if (!url.is_valid() || !url.SchemeIsHTTPOrHTTPS() || !url.has_host()) {
    return false;
  }
  const std::string_view host = url.host();
  const bool loopback = host == "127.0.0.1" || host == "localhost" ||
                        host == "[::1]" || host == "::1";
  if (!loopback) {
    return false;
  }
  const std::string_view path = url.path();
  return path == "/v1/takeover" || path.starts_with("/v1/takeover/") ||
         path == "/v1/remote-takeover" ||
         path.starts_with("/v1/remote-takeover/");
}

bool IsSyncableItemUrl(const GURL& url) {
  return url.is_valid() && url.SchemeIsHTTPOrHTTPS() && url.has_host() &&
         !url.has_username() && !url.has_password() &&
         !IsTakeoverUrl(url) &&
         url.spec().size() <= kMaxItemUrlBytes;
}

bool IsValidItemId(std::string_view id) {
  return !base::TrimWhitespaceASCII(id, base::TRIM_ALL).empty() &&
         id.size() <= kMaxItemIdBytes &&
         std::ranges::none_of(id, [](char c) {
           return static_cast<unsigned char>(c) < 0x20 || c == 0x7f;
         });
}

base::DictValue HistoryUpsert(const HistoryItem& item, int64_t hlc) {
  return base::DictValue()
      .Set("url", item.url)
      .Set("title", item.title)
      .Set("lastVisitTime", item.last_visit_time)
      .Set("visitCount", static_cast<double>(std::max<int64_t>(
                             item.visit_count, 1)))
      .Set("hlc", static_cast<double>(hlc));
}

base::DictValue BookmarkUpsert(const BookmarkItem& item, int64_t hlc) {
  return base::DictValue()
      .Set("id", item.id)
      .Set("title", item.title)
      .Set("url", item.url)
      .Set("folder", item.folder)
      .Set("hlc", static_cast<double>(hlc))
      .Set("updatedAt", static_cast<double>(hlc));
}

base::DictValue ItemTombstone(std::string_view id, int64_t hlc) {
  // `id` alone identifies the item; `url` would be read as a second id.
  return base::DictValue()
      .Set("id", id)
      .Set("itemKey", id)
      .Set("hlc", static_cast<double>(hlc))
      .Set("deletedAt", static_cast<double>(hlc));
}

base::DictValue HistoryDelta(std::string_view vault_id,
                             std::string_view request_id,
                             base::ListValue upserts,
                             base::ListValue deletes) {
  return base::DictValue()
      .Set("tag", tags::kHistoryDelta)
      .Set("vaultId", vault_id)
      .Set("requestId", request_id)
      .Set("upserts", std::move(upserts))
      .Set("deletes", std::move(deletes));
}

base::DictValue BookmarksDelta(std::string_view vault_id,
                               std::string_view request_id,
                               base::ListValue upserts,
                               base::ListValue deletes) {
  return base::DictValue()
      .Set("tag", tags::kBookmarksDelta)
      .Set("vaultId", vault_id)
      .Set("requestId", request_id)
      .Set("upserts", std::move(upserts))
      .Set("deletes", std::move(deletes));
}

std::string JoinFolderPath(const std::vector<std::string>& titles) {
  return CleanItemText(base::JoinString(titles, kFolderSeparator));
}

std::vector<std::string> SplitFolderPath(std::string_view folder) {
  return base::SplitStringUsingSubstr(folder, kFolderSeparator,
                                      base::KEEP_WHITESPACE,
                                      base::SPLIT_WANT_NONEMPTY);
}

std::optional<BookmarkRoot> MatchBookmarkRoot(
    std::string_view segment,
    const std::vector<std::string>& local_titles) {
  // Chromium's titles on every platform, Firefox's, and the ids the legacy
  // tree format used.
  static constexpr std::pair<std::string_view, BookmarkRoot> kAliases[] = {
      {"bookmarks bar", BookmarkRoot::kBookmarkBar},
      {"bookmark bar", BookmarkRoot::kBookmarkBar},
      {"bookmarks toolbar", BookmarkRoot::kBookmarkBar},
      {"favorites bar", BookmarkRoot::kBookmarkBar},
      {"bookmark_bar", BookmarkRoot::kBookmarkBar},
      {"other bookmarks", BookmarkRoot::kOther},
      {"other", BookmarkRoot::kOther},
      {"mobile bookmarks", BookmarkRoot::kMobile},
      {"mobile", BookmarkRoot::kMobile},
      {"synced", BookmarkRoot::kMobile},
  };
  const std::string wanted = base::ToLowerASCII(segment);
  for (size_t i = 0; i < local_titles.size() && i < 3; ++i) {
    if (!local_titles[i].empty() &&
        base::ToLowerASCII(local_titles[i]) == wanted) {
      return static_cast<BookmarkRoot>(i);
    }
  }
  for (const auto& [alias, root] : kAliases) {
    if (alias == wanted) {
      return root;
    }
  }
  return std::nullopt;
}

std::string BookmarkDigest(const BookmarkItem& item) {
  const std::string json =
      base::WriteJson(base::ListValue()
                          .Append(item.title)
                          .Append(item.url)
                          .Append(item.folder))
          .value_or(std::string());
  return base::HexEncodeLower(crypto::hash::Sha256(json)).substr(0, 32);
}

BookmarkChanges::BookmarkChanges() = default;
BookmarkChanges::BookmarkChanges(BookmarkChanges&&) = default;
BookmarkChanges& BookmarkChanges::operator=(BookmarkChanges&&) = default;
BookmarkChanges::~BookmarkChanges() = default;

BookmarkChanges DiffBookmarks(
    const std::map<std::string, std::string>& synced,
    const std::map<std::string, BookmarkItem>& current) {
  BookmarkChanges changes;
  for (const auto& [id, item] : current) {
    const auto known = synced.find(id);
    if (known == synced.end() || known->second != BookmarkDigest(item)) {
      changes.upserts.push_back(id);
    }
  }
  for (const auto& [id, digest] : synced) {
    if (!current.contains(id)) {
      changes.deletes.push_back(id);
    }
  }
  return changes;
}

base::DictValue SpaceToJson(const SpaceMetadata& space) {
  auto json = base::DictValue()
                  .Set("spaceId", space.space_id)
                  .Set("contextId", space.context_id)
                  .Set("name", space.name)
                  .Set("icon", space.icon)
                  .Set("color", space.color)
                  .Set("updatedAt", space.updated_at);
  // An unbound Space has no vault yet: never send an invalid id.
  if (!space.vault_id.empty()) {
    json.Set("vaultId", space.vault_id);
  }
  return json;
}

base::DictValue SpaceMetadataUpdate(int64_t version, base::ListValue spaces) {
  return base::DictValue()
      .Set("tag", tags::kSpaceMetadataUpdate)
      .Set("version", static_cast<double>(version))
      .Set("spaces", std::move(spaces));
}

Welcome::Welcome() = default;
Welcome::Welcome(Welcome&&) = default;
Welcome& Welcome::operator=(Welcome&&) = default;
Welcome::~Welcome() = default;

std::optional<Welcome> ParseWelcome(const base::DictValue& message) {
  const std::string* node_id = message.FindString("nodeId");
  const std::optional<int> version = message.FindInt("protocolVersion");
  if (!node_id || node_id->empty() || !version ||
      *version != kProtocolVersion) {
    return std::nullopt;
  }
  Welcome welcome;
  welcome.protocol_version = *version;
  welcome.node_id = *node_id;
  if (const std::string* name = message.FindString("deviceName")) {
    welcome.device_name = *name;
  }
  if (const base::ListValue* vaults = message.FindList("vaults")) {
    for (const base::Value& vault : *vaults) {
      const std::string* id =
          vault.is_dict() ? vault.GetDict().FindString("vaultId") : nullptr;
      if (id && IsValidVaultId(*id)) {
        welcome.vault_ids.push_back(*id);
        if (const auto* instance = vault.GetDict().FindString("instanceId");
            instance && !instance->empty()) {
          welcome.vault_instances.Set(*id, *instance);
        }
      }
    }
  }
  if (const base::ListValue* accepted =
          message.FindList("acceptedCapabilities")) {
    for (const base::Value& capability : *accepted) {
      if (capability.is_string()) {
        welcome.accepted_capabilities.push_back(capability.GetString());
      }
    }
  }
  welcome.local_sites = ParseSiteKeys(message.FindList("localSites"));
  return welcome;
}

std::set<std::string> ParseSiteKeys(const base::ListValue* list) {
  std::set<std::string> sites;
  if (list) {
    for (const base::Value& site : *list) {
      if (site.is_string() && !site.GetString().empty() &&
          site.GetString() == SiteKeyForHost(site.GetString())) {
        sites.insert(site.GetString());
      }
    }
  }
  return sites;
}

std::optional<SiteBundle> ParseSiteBundle(const base::DictValue& message) {
  const std::string* vault_id = message.FindString("vaultId");
  const std::string* site_key = message.FindString("siteKey");
  const std::string* node_id = message.FindString("nodeId");
  const base::ListValue* cookies = message.FindList("cookies");
  const base::ListValue* origins = message.FindList("origins");
  if (!vault_id || !IsValidVaultId(*vault_id) || !site_key ||
      site_key->empty() || *site_key != SiteKeyForHost(*site_key) || !node_id ||
      !cookies || cookies->size() > kMaxCookiesPerBundle ||
      (origins && origins->size() > kMaxOriginsPerBundle)) {
    return std::nullopt;
  }
  SiteBundle bundle;
  bundle.vault_id = *vault_id;
  bundle.site_key = *site_key;
  bundle.epoch = Integer(message, "epoch");
  bundle.node_id = *node_id;
  for (const base::Value& cookie : *cookies) {
    if (!cookie.is_dict()) {
      return std::nullopt;
    }
    auto parsed = CookieFromJson(cookie.GetDict());
    // A cookie of another site in this bundle would cross the boundary.
    if (!parsed.has_value() || SiteKeyForCookie(**parsed) != *site_key) {
      return std::nullopt;
    }
    bundle.cookies.Append(CookieToJson(**parsed));
  }
  if (origins) {
    for (const base::Value& value : *origins) {
      std::optional<OriginEntry> origin = OriginFromJson(value);
      if (!origin ||
          SiteKeyForOrigin(*ParseStorageOrigin(origin->origin)) != *site_key) {
        return std::nullopt;
      }
      bundle.origins.push_back(std::move(*origin));
    }
  }
  if (const base::ListValue* opfs = message.FindList("opfsManifests")) {
    bundle.opfs_manifests = opfs->Clone();
  }
  return bundle;
}

std::optional<SiteBundleApplied> ParseSiteBundleApplied(
    const base::DictValue& message) {
  const std::string* vault_id = message.FindString("vaultId");
  const std::string* site_key = message.FindString("siteKey");
  const std::string* node_id = message.FindString("nodeId");
  if (!vault_id || !site_key || !node_id) {
    return std::nullopt;
  }
  SiteBundleApplied applied;
  applied.vault_id = *vault_id;
  applied.site_key = *site_key;
  applied.epoch = Integer(message, "epoch");
  applied.node_id = *node_id;
  if (const std::string* conflict = message.FindString("conflictId")) {
    applied.conflict_id = *conflict;
  }
  return applied;
}

std::optional<FlushRequest> ParseFlushRequest(const base::DictValue& message) {
  const std::string* request_id = message.FindString("requestId");
  const std::string* vault_id = message.FindString("vaultId");
  const std::string* site_key = message.FindString("siteKey");
  if (!request_id || request_id->empty() || !vault_id || !site_key) {
    return std::nullopt;
  }
  return FlushRequest{*request_id, *vault_id, *site_key};
}

std::optional<std::pair<int64_t, std::vector<SpaceMetadata>>> ParseSpaces(
    const base::DictValue& message) {
  const base::ListValue* list = message.FindList("spaces");
  if (!list) {
    return std::nullopt;
  }
  std::vector<SpaceMetadata> spaces;
  for (const base::Value& value : *list) {
    const base::DictValue* entry = value.GetIfDict();
    if (!entry) {
      continue;
    }
    const std::string* space_id = entry->FindString("spaceId");
    const std::string* context_id = entry->FindString("contextId");
    const std::string* name = entry->FindString("name");
    if (!space_id || !context_id || !name || !IsSyncContextId(*context_id) ||
        name->size() > 512) {
      continue;
    }
    SpaceMetadata space;
    space.space_id = *space_id;
    space.context_id = *context_id;
    space.name = *name;
    if (const std::string* vault = entry->FindString("vaultId");
        vault && IsValidVaultId(*vault)) {
      space.vault_id = *vault;
    }
    if (const std::string* icon = entry->FindString("icon");
        icon && icon->size() <= 512) {
      space.icon = *icon;
    }
    if (const std::string* color = entry->FindString("color");
        color && color->size() <= 128) {
      space.color = *color;
    }
    space.updated_at = entry->FindDouble("updatedAt").value_or(0);
    spaces.push_back(std::move(space));
  }
  return std::make_pair(Integer(message, "version"), std::move(spaces));
}

ItemsSync::ItemsSync() = default;
ItemsSync::ItemsSync(ItemsSync&&) = default;
ItemsSync& ItemsSync::operator=(ItemsSync&&) = default;
ItemsSync::~ItemsSync() = default;

std::optional<ItemsSync> ParseItemsSync(const base::DictValue& message) {
  const std::string* tag = message.FindString("tag");
  const std::string* vault_id = message.FindString("vaultId");
  if (!tag || (*tag != tags::kHistorySync && *tag != tags::kBookmarksSync) ||
      !vault_id || !IsValidVaultId(*vault_id)) {
    return std::nullopt;
  }
  ItemsSync sync;
  sync.is_bookmarks = *tag == tags::kBookmarksSync;
  sync.vault_id = *vault_id;
  if (const std::optional<double> cursor = message.FindDouble("cursor");
      cursor && std::isfinite(*cursor) && *cursor >= 0) {
    sync.cursor = static_cast<int64_t>(*cursor);
  }
  sync.full = message.FindBool("full").value_or(false);
  sync.more = message.FindBool("more")
                  .value_or(message.FindBool("hasMore").value_or(false));
  auto text = [](const base::DictValue& item, std::string_view key) {
    const std::string* value = item.FindString(key);
    return value ? *value : std::string();
  };
  if (const base::ListValue* items = message.FindList("items")) {
    for (const base::Value& value : *items) {
      const base::DictValue* item = value.GetIfDict();
      if (!item) {
        continue;
      }
      const GURL url(text(*item, "url"));
      if (!IsSyncableItemUrl(url)) {
        continue;
      }
      if (sync.is_bookmarks) {
        SyncedBookmark bookmark;
        bookmark.item.id = text(*item, "id");
        if (!IsValidItemId(bookmark.item.id) ||
            item->FindBool("isFolder").value_or(false)) {
          continue;
        }
        bookmark.item.url = url.spec();
        bookmark.item.title = CleanItemText(text(*item, "title"));
        bookmark.item.folder = CleanItemText(text(*item, "folder"));
        bookmark.updated_at = item->FindDouble("updatedAt").value_or(0);
        sync.bookmarks.push_back(std::move(bookmark));
        continue;
      }
      const std::optional<double> visited = item->FindDouble("lastVisitTime");
      if (!visited || !std::isfinite(*visited) || *visited <= 0) {
        continue;
      }
      HistoryItem visit;
      // The URL is the item's id, canonical as Chromium's history keeps it.
      visit.url = url.spec();
      visit.title = CleanItemText(text(*item, "title"));
      visit.last_visit_time = *visited;
      visit.visit_count = Integer(*item, "visitCount");
      sync.history.push_back(std::move(visit));
    }
  }
  const base::ListValue* deletes = message.FindList("deletes");
  if (!deletes) {
    deletes = message.FindList("tombstones");
  }
  if (deletes) {
    for (const base::Value& value : *deletes) {
      ItemDelete deleted;
      if (value.is_string()) {
        deleted.id = value.GetString();
      } else if (const base::DictValue* item = value.GetIfDict()) {
        for (const char* key : {"id", "itemKey", "url"}) {
          if (const std::string* id = item->FindString(key)) {
            deleted.id = *id;
            break;
          }
        }
        for (const char* key : {"updatedAt", "deletedAt", "hlc"}) {
          if (const std::optional<double> at = item->FindDouble(key);
              at && std::isfinite(*at) && *at > 0) {
            deleted.updated_at = *at;
            break;
          }
        }
      }
      if (!sync.is_bookmarks) {
        const GURL url(deleted.id);
        deleted.id = IsSyncableItemUrl(url) ? url.spec() : std::string();
      }
      if (sync.is_bookmarks ? IsValidItemId(deleted.id)
                            : !deleted.id.empty()) {
        sync.deletes.push_back(std::move(deleted));
      }
    }
  }
  return sync;
}

std::optional<ItemsReply> ParseItemsReply(const base::DictValue& message) {
  const std::string* tag = message.FindString("tag");
  const std::string* request_id = message.FindString("requestId");
  if (!tag || !request_id || request_id->empty()) {
    return std::nullopt;
  }
  ItemsReply reply;
  reply.request_id = *request_id;
  if (*tag == "Ack") {
    const std::string* of = message.FindString("for");
    if (!of || (*of != tags::kHistoryDelta && *of != tags::kBookmarksDelta)) {
      return std::nullopt;
    }
    reply.ok = true;
    return reply;
  }
  if (*tag == "Error") {
    if (const std::string* code = message.FindString("code")) {
      reply.code = *code;
    }
    return reply;
  }
  return std::nullopt;
}

}  // namespace squishy_sync::v1
