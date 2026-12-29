// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/executor/squishy_sync/protocol.h"

#include <memory>
#include <set>
#include <string>
#include <utility>
#include <vector>

#include "base/json/json_reader.h"
#include "base/strings/strcat.h"
#include "base/time/time.h"
#include "net/cookies/canonical_cookie.h"
#include "net/http/http_response_headers.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "url/gurl.h"
#include "url/origin.h"

namespace squishy_sync::v1 {
namespace {

std::unique_ptr<net::CanonicalCookie> Cookie(const std::string& host,
                                             const std::string& name,
                                             const std::string& value,
                                             bool host_only = false) {
  return net::CanonicalCookie::CreateSanitizedCookie(
      GURL("https://" + host), name, value, host_only ? "" : "." + host, "/",
      base::Time::Now(), base::Time::Now() + base::Days(30), base::Time(),
      /*secure=*/true, /*http_only=*/true, net::CookieSameSite::LAX_MODE,
      net::COOKIE_PRIORITY_DEFAULT, std::nullopt, nullptr);
}

OriginEntry Origin(const std::string& origin, StorageItems items = {}) {
  OriginEntry entry;
  entry.origin = origin;
  entry.local_storage = std::move(items);
  return entry;
}

base::DictValue Json(std::string_view text) {
  return base::JSONReader::ReadDict(text, base::JSON_PARSE_RFC).value();
}

TEST(SquishySyncProtocol, BoundSessionHeadersBelongToGoogleHttpsResponses) {
  const GURL accounts("https://accounts.google.com/login");
  EXPECT_FALSE(IsGoogleBoundSessionResponse(accounts, nullptr));
  for (const char* name : {"sEc-SeSsIoN-GoOgLe-Registration-List",
                           "Sec-Session-Google-Challenge"}) {
    const auto headers = net::HttpResponseHeaders::TryToCreate(
        base::StrCat({"HTTP/1.1 302 Found\r\n", name, ": fixture\r\n\r\n"}));
    ASSERT_TRUE(headers);
    EXPECT_TRUE(IsGoogleBoundSessionResponse(accounts, headers.get()));
    EXPECT_TRUE(IsGoogleBoundSessionResponse(GURL("https://google.com"),
                                             headers.get()));
    for (const char* url : {"http://google.com", "https://notgoogle.com",
                            "https://google.com.example.org"}) {
      EXPECT_FALSE(IsGoogleBoundSessionResponse(GURL(url), headers.get()));
    }
  }
  const auto unrelated = net::HttpResponseHeaders::TryToCreate(
      "HTTP/1.1 200 OK\r\nX-Test: Sec-Session-Google-Challenge\r\n\r\n");
  EXPECT_FALSE(IsGoogleBoundSessionResponse(accounts, unrelated.get()));
}

TEST(SquishySyncProtocol, SiteKeysAreRegistrableDomains) {
  EXPECT_EQ("github.com", SiteKeyForHost("github.com"));
  EXPECT_EQ("github.com", SiteKeyForHost("api.GitHub.com"));
  EXPECT_EQ("github.com", SiteKeyForHost(".github.com"));
  EXPECT_EQ("example.co.uk", SiteKeyForHost("a.b.example.co.uk"));
  // Private registries are their own sites per tenant.
  EXPECT_EQ("alice.github.io", SiteKeyForHost("www.alice.github.io"));
  EXPECT_EQ("localhost", SiteKeyForHost("localhost"));
  EXPECT_EQ("127.0.0.1", SiteKeyForHost("127.0.0.1"));
  EXPECT_EQ("[::1]", SiteKeyForHost("[::1]"));
  EXPECT_EQ("github.com", SiteKeyForOrigin(url::Origin::Create(
                              GURL("https://gist.github.com:8443/x"))));
}

TEST(SquishySyncProtocol, ClientSocketUrl) {
  EXPECT_EQ("ws://127.0.0.1:7543/v1/client/ws?token=abc",
            ClientSocketUrl(GURL("http://127.0.0.1:7543"), "abc").spec());
  EXPECT_EQ("wss://host.example/v1/client/ws",
            ClientSocketUrl(GURL("https://host.example/"), "").spec());
  EXPECT_EQ("ws://127.0.0.1:1/custom",
            ClientSocketUrl(GURL("ws://127.0.0.1:1/custom"), "").spec());
  EXPECT_FALSE(ClientSocketUrl(GURL("ftp://127.0.0.1/"), "").is_valid());
  EXPECT_FALSE(
      ClientSocketUrl(GURL("http://user:pw@127.0.0.1/"), "").is_valid());
}

TEST(SquishySyncProtocol, LocalSessionChangesInvalidateStagedStorage) {
  base::ListValue staged;
  staged.Append(CookieToJson(*Cookie("example.com", "account", "old")));
  base::ListValue live = staged.Clone();
  EXPECT_TRUE(ApplyCookiesMatch(staged, live));
  live[0].GetDict().Set("httpOnly", false);
  EXPECT_FALSE(ApplyCookiesMatch(staged, live));
  live = staged.Clone();
  live.Append(CookieToJson(*Cookie("example.com", "login", "fresh")));
  EXPECT_FALSE(ApplyCookiesMatch(staged, live));
  live.clear();
  EXPECT_FALSE(ApplyCookiesMatch(staged, live));
  live.Append(CookieToJson(*Cookie("example.com", "account", "fresh")));
  EXPECT_FALSE(ApplyCookiesMatch(staged, live));
  live.clear();
  live.Append(CookieToJson(*Cookie("example.com", "account", "old", true)));
  EXPECT_FALSE(ApplyCookiesMatch(staged, live));
  live.clear();
  staged[0].GetDict().Set("expirationDate", 1.0);
  EXPECT_TRUE(ApplyCookiesMatch(staged, live));
}

TEST(SquishySyncProtocol, RestartPreservesOnlyUnobservedSessionScopes) {
  auto sid = CookieFromJson(Json(R"({
    "domain":"app.example.com", "hostOnly":true, "name":"sid",
    "path":"/", "value":"original", "session":true
  })"));
  ASSERT_TRUE(sid.has_value());
  SessionCookieScopes first;
  SiteBundle initial;
  initial.cookies.Append(CookieToJson(**sid));
  initial.cookies.Append(CookieToJson(*Cookie("example.com", "prefs", "dark")));
  first.Capture(initial);
  const auto saved = first.Save();
  ASSERT_EQ(1u, saved.size());
  // Independent vector from the extension's digest(cookieKey(c)).
  EXPECT_EQ("637d01a796bdc1809346e1beed610d2753fb5f8369f3756c4010688895f2e3ea",
            saved.front().GetString());

  SessionCookieScopes legacy;
  legacy.LoadBase(initial);
  SiteBundle empty;
  legacy.Capture(empty);
  EXPECT_EQ(saved, empty.preserve_session_cookies);

  SessionCookieScopes restarted;
  restarted.Load(saved);
  SiteBundle edit;
  edit.cookies.Append(CookieToJson(*Cookie("example.com", "prefs", "light")));
  restarted.Capture(edit);
  auto push = SiteBundlePush(edit, 1, "node");
  ASSERT_TRUE(push.FindList("preserveSessionCookies"));
  EXPECT_EQ(saved, *push.FindList("preserveSessionCookies"));
  EXPECT_EQ(saved, restarted.Save());
  edit.origins.push_back(Origin("https://app.example.com", {{"a", "b"}}));
  restarted.Capture(edit);
  EXPECT_EQ(saved, edit.preserve_session_cookies);

  // Removal between reads must survive another offline restart, even
  // though the next jar is identical to the last one.
  const std::string before = BundleFingerprint(edit);
  restarted.Changed(**sid, /*removed=*/true);
  SessionCookieScopes offline;
  offline.Load(restarted.Save());
  offline.Capture(edit);
  EXPECT_NE(before, BundleFingerprint(edit));
  EXPECT_FALSE(SiteBundlePush(edit, 2, "node").contains("preserveSessionCookies"));

  restarted.Load(saved);
  auto rotated = CookieToJson(**sid);
  rotated.Set("value", "rotated");
  edit.cookies.Append(std::move(rotated));
  restarted.Capture(edit);
  EXPECT_TRUE(edit.preserve_session_cookies.empty());
  EXPECT_EQ(saved, restarted.Save());
  edit.cookies.clear();
  restarted.Capture(edit);
  EXPECT_TRUE(restarted.Save().empty());
  EXPECT_TRUE(edit.preserve_session_cookies.empty());
}

TEST(SquishySyncProtocol, HelloAnnouncesNativeClient) {
  base::DictValue hello =
      Hello("native-macbook-1", "MacBook",
            {{"default", "personal"}, {"work-space", "work"}}, {});
  EXPECT_EQ("Hello", *hello.FindString("tag"));
  EXPECT_EQ(1, hello.FindInt("protocolVersion"));
  EXPECT_EQ("native", *hello.FindString("clientKind"));
  EXPECT_EQ("native-macbook-1", *hello.FindString("clientId"));
  EXPECT_EQ("MacBook", *hello.FindString("deviceName"));
  EXPECT_FALSE(hello.contains("cursors"));
  const base::ListValue* capabilities = hello.FindList("capabilities");
  ASSERT_TRUE(capabilities);
  for (const char* expected :
       {"site-bundles", "flush", "apply-bundle", "bookmarks", "history",
        "multi-vault", "native-idb", "executor-commands", "space-metadata",
        "session-cookie-preservation"}) {
    EXPECT_TRUE(capabilities->contains(expected)) << expected;
  }
  EXPECT_EQ(10u, capabilities->size());
  const base::ListValue* bindings = hello.FindList("vaultBindings");
  ASSERT_TRUE(bindings);
  ASSERT_EQ(2u, bindings->size());
  EXPECT_FALSE((*bindings)[0].GetDict().contains("instanceId"));
  EXPECT_EQ("work-space", *(*bindings)[1].GetDict().FindString("contextId"));
  EXPECT_EQ("work", *(*bindings)[1].GetDict().FindString("vaultId"));

  // The daemon's cursor map: vaultId -> { bookmarks, history }.
  base::DictValue cursors = Json(R"({"personal": {"history": 42}})");
  EXPECT_EQ(42, Hello("c", "d", {}, cursors)
                    .FindDict("cursors")
                    ->FindDict("personal")
                    ->FindInt("history"));
}

TEST(SquishySyncProtocol, HelloPinsTheChosenIdentityRegardlessOfListOrder) {
  auto welcome = ParseWelcome(Json(R"({
    "tag": "Welcome", "protocolVersion": 1, "nodeId": "node",
    "vaults": [{"vaultId": "work", "instanceId": "first"},
               {"vaultId": "personal", "instanceId": "chosen"}]})"));
  ASSERT_TRUE(welcome);
  const auto* instance = welcome->vault_instances.FindString("personal");
  ASSERT_TRUE(instance);
  EXPECT_EQ("chosen", *instance);
  auto hello = Hello("browser", "Desk", {{"default", "personal", *instance}}, {});
  const auto* bindings = hello.FindList("vaultBindings");
  ASSERT_TRUE(bindings);
  ASSERT_EQ(1u, bindings->size());
  EXPECT_EQ("personal", *bindings->front().GetDict().FindString("vaultId"));
  EXPECT_EQ("chosen", *bindings->front().GetDict().FindString("instanceId"));
}

TEST(SquishySyncProtocol, CookiesUseTheExtensionShape) {
  auto cookie = Cookie("github.com", "user_session", "s3cret");
  ASSERT_TRUE(cookie);
  base::DictValue json = CookieToJson(*cookie);
  EXPECT_EQ(".github.com", *json.FindString("domain"));
  EXPECT_EQ("lax", *json.FindString("sameSite"));
  EXPECT_EQ(false, json.FindBool("hostOnly"));
  EXPECT_EQ(false, json.FindBool("session"));
  EXPECT_EQ(true, json.FindBool("httpOnly"));
  ASSERT_TRUE(json.FindDouble("expirationDate"));
  EXPECT_FALSE(json.contains("expires"));

  auto parsed = CookieFromJson(json);
  ASSERT_TRUE(parsed.has_value()) << parsed.error();
  EXPECT_EQ(cookie->Name(), (*parsed)->Name());
  EXPECT_EQ(cookie->Value(), (*parsed)->Value());
  EXPECT_EQ(cookie->Domain(), (*parsed)->Domain());
  EXPECT_EQ(cookie->SameSite(), (*parsed)->SameSite());
  EXPECT_EQ(json, CookieToJson(**parsed));

  auto host_only = Cookie("app.example.com", "a", "b", /*host_only=*/true);
  EXPECT_EQ("app.example.com", *CookieToJson(*host_only).FindString("domain"));

  // The extension's chrome.cookies objects parse too.
  auto extension = CookieFromJson(Json(R"({
    "name": "sid", "value": "1", "domain": ".example.org", "path": "/",
    "secure": true, "httpOnly": false, "hostOnly": false,
    "sameSite": "no_restriction", "session": true, "storeId": "0"})"));
  ASSERT_TRUE(extension.has_value()) << extension.error();
  EXPECT_FALSE((*extension)->IsPersistent());
  EXPECT_EQ(net::CookieSameSite::NO_RESTRICTION, (*extension)->SameSite());
  EXPECT_FALSE(CookieFromJson(Json(R"({"name": "x", "value": "y",
      "domain": "a.com", "partitionKey": {"topLevelSite": "https://b.com"}})"))
                   .has_value());
}

TEST(SquishySyncProtocol, GroupsCookiesAndStorageByETldPlusOne) {
  net::CookieList cookies;
  cookies.push_back(*Cookie("github.com", "a", "1"));
  cookies.push_back(*Cookie("api.github.com", "b", "2", /*host_only=*/true));
  cookies.push_back(*Cookie("example.co.uk", "c", "3"));
  std::vector<OriginEntry> origins;
  origins.push_back(Origin("https://gist.github.com", {{"k", "v"}}));
  origins.push_back(Origin("https://news.ycombinator.com", {{"x", "y"}}));
  origins.push_back(Origin("chrome://settings"));

  auto sites = GroupBySite("personal", cookies, std::move(origins));
  ASSERT_EQ(3u, sites.size());
  const SiteBundle& github = sites.at("github.com");
  EXPECT_EQ("personal", github.vault_id);
  EXPECT_EQ("github.com", github.site_key);
  EXPECT_EQ(2u, github.cookies.size());
  ASSERT_EQ(1u, github.origins.size());
  EXPECT_EQ("https://gist.github.com", github.origins[0].origin);
  EXPECT_EQ(1u, sites.at("example.co.uk").cookies.size());
  EXPECT_TRUE(sites.at("example.co.uk").origins.empty());
  EXPECT_TRUE(sites.at("ycombinator.com").cookies.empty());
  EXPECT_EQ(1u, sites.at("ycombinator.com").origins.size());
}

TEST(SquishySyncProtocol, FingerprintIgnoresOrderButNotContent) {
  net::CookieList forward;
  forward.push_back(*Cookie("github.com", "a", "1"));
  forward.push_back(*Cookie("github.com", "b", "2"));
  net::CookieList backward(forward.rbegin(), forward.rend());
  std::vector<OriginEntry> first;
  first.push_back(Origin("https://github.com", {{"k", "v"}}));
  first.push_back(Origin("https://gist.github.com"));
  std::vector<OriginEntry> second;
  second.push_back(Origin("https://gist.github.com"));
  second.push_back(Origin("https://github.com", {{"k", "v"}}));

  SiteBundle a =
      std::move(GroupBySite("v", forward, std::move(first)).at("github.com"));
  SiteBundle b =
      std::move(GroupBySite("v", backward, std::move(second)).at("github.com"));
  b.epoch = 7;
  b.node_id = "other";
  EXPECT_EQ(BundleFingerprint(a), BundleFingerprint(b));

  b.origins[1].local_storage["k"] = "changed";
  EXPECT_NE(BundleFingerprint(a), BundleFingerprint(b));
}

TEST(SquishySyncProtocol, ClientFramesUseIntegerEpochsAndTimestamps) {
  base::DictValue push = SiteBundlePush(SiteBundle(), 3, "node-a");
  push.Set("visitedAt", 1797458000123.0);
  push.Set("fraction", 17.25);
  auto encoded = EncodeClientMessage(push);
  ASSERT_TRUE(encoded);
  EXPECT_EQ(3, Json(*encoded).FindInt("baseEpoch"));
  EXPECT_NE(std::string::npos, encoded->find(R"("visitedAt":1797458000123)"));
  EXPECT_EQ(std::string::npos, encoded->find("1797458000123.0"));
  EXPECT_EQ(17.25, Json(*encoded).FindDouble("fraction"));
}

TEST(SquishySyncProtocol, PushAndUpdateRoundTrip) {
  net::CookieList cookies;
  cookies.push_back(*Cookie("github.com", "user_session", "s"));
  std::vector<OriginEntry> origins;
  OriginEntry origin = Origin("https://github.com", {{"theme", "dark"}});
  origin.native_indexed_db.emplace();
  origin.native_indexed_db->Set("storageKey", "https://github.com/");
  origin.native_indexed_db->Set("files", base::ListValue());
  origin.passthrough.Set("indexedDb", base::ListValue().Append("kept"));
  origins.push_back(std::move(origin));
  SiteBundle bundle = std::move(
      GroupBySite("work", cookies, std::move(origins)).at("github.com"));

  base::DictValue push = SiteBundlePush(bundle, 3, "node-a");
  EXPECT_EQ("SiteBundlePush", *push.FindString("tag"));
  EXPECT_EQ("work", *push.FindString("vaultId"));
  EXPECT_EQ("github.com", *push.FindString("siteKey"));
  EXPECT_EQ(3, push.FindDouble("baseEpoch"));
  EXPECT_EQ("node-a", *push.FindString("baseNodeId"));
  EXPECT_TRUE(push.FindList("opfsManifests"));
  const base::DictValue& wire_origin = (*push.FindList("origins"))[0].GetDict();
  EXPECT_EQ("dark", *wire_origin.FindDict("localStorage")->FindString("theme"));
  EXPECT_TRUE(wire_origin.FindDict("nativeIndexedDb"));
  // Another client's fields survive a native push.
  EXPECT_TRUE(wire_origin.FindList("indexedDb"));

  // The daemon's update carries the same content at a new version.
  push.Set("tag", "SiteBundleUpdate");
  push.Set("epoch", 4);
  push.Set("nodeId", "node-b");
  std::optional<SiteBundle> update = ParseSiteBundle(push);
  ASSERT_TRUE(update);
  EXPECT_EQ(4, update->epoch);
  EXPECT_EQ("node-b", update->node_id);
  EXPECT_EQ(BundleFingerprint(bundle), BundleFingerprint(*update));
  EXPECT_TRUE(update->origins[0].passthrough.FindList("indexedDb"));
}

TEST(SquishySyncProtocol, RejectsBundlesThatCrossSites) {
  base::DictValue update = Json(R"({
    "tag": "SiteBundleUpdate", "vaultId": "personal", "siteKey": "github.com",
    "epoch": 2, "nodeId": "n", "opfsManifests": [],
    "cookies": [{"name": "a", "value": "1", "domain": ".evil.com",
                 "path": "/", "hostOnly": false, "secure": true}],
    "origins": []})");
  EXPECT_FALSE(ParseSiteBundle(update));
  update.Set("cookies", base::ListValue());
  update.Set("origins", base::ListValue().Append(base::DictValue().Set(
                            "origin", "https://evil.com")));
  EXPECT_FALSE(ParseSiteBundle(update));
  update.Set("origins", base::ListValue());
  update.Set("siteKey", "www.github.com");
  EXPECT_FALSE(ParseSiteBundle(update));
  update.Set("siteKey", "github.com");
  update.Set("vaultId", "bad vault");
  EXPECT_FALSE(ParseSiteBundle(update));
  update.Set("vaultId", "personal");
  EXPECT_TRUE(ParseSiteBundle(update));
}

// A bundle of `site_key` carrying `cookies`, as the daemon sends it.
base::DictValue Update(std::string_view site_key, base::ListValue cookies) {
  return base::DictValue()
      .Set("tag", "SiteBundleUpdate")
      .Set("vaultId", "personal")
      .Set("siteKey", site_key)
      .Set("epoch", 2)
      .Set("nodeId", "n")
      .Set("opfsManifests", base::ListValue())
      .Set("origins", base::ListValue())
      .Set("cookies", std::move(cookies));
}

TEST(SquishySyncProtocol, AcceptsNamelessCookies) {
  // `Set-Cookie: opaque` on app.example.com, as sq and chrome.cookies send it.
  base::DictValue update = Update(
      "example.com",
      base::ListValue()
          .Append(Json(R"({"name": "", "value": "opaque",
              "domain": "app.example.com", "path": "/", "hostOnly": true,
              "secure": true, "httpOnly": false, "sameSite": "unspecified",
              "session": true})"))
          .Append(Json(R"({"name": "sid", "value": "1",
              "domain": ".example.com", "path": "/", "hostOnly": false,
              "secure": true, "sameSite": "lax", "session": true})")));
  std::optional<SiteBundle> bundle = ParseSiteBundle(update);
  ASSERT_TRUE(bundle);
  ASSERT_EQ(2u, bundle->cookies.size());
  const base::DictValue& nameless = bundle->cookies[0].GetDict();
  EXPECT_EQ("", *nameless.FindString("name"));
  EXPECT_EQ("opaque", *nameless.FindString("value"));
  EXPECT_EQ("app.example.com", *nameless.FindString("domain"));
  EXPECT_EQ(true, nameless.FindBool("hostOnly"));

  // The read side pushes it too.
  auto stored = Cookie("app.example.com", "", "opaque", /*host_only=*/true);
  ASSERT_TRUE(stored);
  net::CookieList jar;
  jar.push_back(*stored);
  EXPECT_EQ(1u, GroupBySite("personal", jar, {}).at("example.com")
                    .cookies.size());

  // A cookie with neither a name nor a value is still invalid.
  update.Set("cookies", base::ListValue().Append(Json(R"({"name": "",
      "value": "", "domain": "app.example.com", "hostOnly": true})")));
  EXPECT_FALSE(ParseSiteBundle(update));
}

TEST(SquishySyncProtocol, KeepsHostOnlyAndDomainCookiesOfOneName) {
  net::CookieList jar;
  jar.push_back(*Cookie("app.example.com", "sid", "host", /*host_only=*/true));
  jar.push_back(*Cookie("app.example.com", "sid", "domain"));
  SiteBundle read =
      std::move(GroupBySite("personal", jar, {}).at("example.com"));
  ASSERT_EQ(2u, read.cookies.size());

  base::DictValue push = SiteBundlePush(read, 1, "a");
  push.Set("tag", "SiteBundleUpdate");
  push.Set("nodeId", "b");
  std::optional<SiteBundle> update = ParseSiteBundle(push);
  ASSERT_TRUE(update);
  ASSERT_EQ(2u, update->cookies.size());
  std::set<std::pair<std::string, std::string>> seen;
  for (const base::Value& cookie : update->cookies) {
    seen.emplace(*cookie.GetDict().FindString("domain"),
                 *cookie.GetDict().FindString("value"));
  }
  EXPECT_EQ((std::set<std::pair<std::string, std::string>>{
                {"app.example.com", "host"}, {".app.example.com", "domain"}}),
            seen);

  // Equal content fingerprints equally in either order.
  net::CookieList reversed(jar.rbegin(), jar.rend());
  SiteBundle other =
      std::move(GroupBySite("personal", reversed, {}).at("example.com"));
  EXPECT_EQ(BundleFingerprint(read), BundleFingerprint(other));
  EXPECT_EQ(BundleFingerprint(read), BundleFingerprint(*update));
  // And differs when only the scope of one cookie changes.
  net::CookieList rescoped;
  rescoped.push_back(
      *Cookie("app.example.com", "sid", "domain", /*host_only=*/true));
  rescoped.push_back(*Cookie("app.example.com", "sid", "host"));
  SiteBundle swapped =
      std::move(GroupBySite("personal", rescoped, {}).at("example.com"));
  EXPECT_NE(BundleFingerprint(read), BundleFingerprint(swapped));
}

TEST(SquishySyncProtocol, IpLiteralSitesRoundTrip) {
  for (const char* host : {"127.0.0.1", "[::1]"}) {
    SCOPED_TRACE(host);
    auto stored = Cookie(host, "sid", "v", /*host_only=*/true);
    ASSERT_TRUE(stored);
    EXPECT_EQ(host, SiteKeyForCookie(*stored));
    net::CookieList jar;
    jar.push_back(*stored);
    std::vector<OriginEntry> origins;
    origins.push_back(Origin(base::StrCat({"https://", host, ":8443"})));
    SiteBundle read =
        std::move(GroupBySite("personal", jar, std::move(origins)).at(host));
    ASSERT_EQ(1u, read.cookies.size());
    EXPECT_EQ(host, *read.cookies[0].GetDict().FindString("domain"));
    EXPECT_EQ(true, read.cookies[0].GetDict().FindBool("hostOnly"));
    ASSERT_EQ(1u, read.origins.size());

    base::DictValue push = SiteBundlePush(read, 0, "");
    push.Set("tag", "SiteBundleUpdate");
    push.Set("nodeId", "b");
    std::optional<SiteBundle> update = ParseSiteBundle(push);
    ASSERT_TRUE(update);
    EXPECT_EQ(BundleFingerprint(read), BundleFingerprint(*update));

    // A peer's Domain flag on an IP literal lands as Chromium's host-only
    // cookie instead of rejecting the whole site.
    base::DictValue scoped = read.cookies[0].GetDict().Clone();
    scoped.Set("hostOnly", false);
    scoped.Set("domain", base::StrCat({".", host}));
    std::optional<SiteBundle> lenient = ParseSiteBundle(
        Update(host, base::ListValue().Append(std::move(scoped))));
    ASSERT_TRUE(lenient);
    ASSERT_EQ(1u, lenient->cookies.size());
    EXPECT_EQ(host, *lenient->cookies[0].GetDict().FindString("domain"));
    EXPECT_EQ(true, lenient->cookies[0].GetDict().FindBool("hostOnly"));
  }
  // An IP cookie in another site's bundle still crosses the boundary.
  EXPECT_FALSE(ParseSiteBundle(Update(
      "example.com", base::ListValue().Append(Json(R"({"name": "a",
          "value": "1", "domain": "127.0.0.1", "hostOnly": true})")))));
}

TEST(SquishySyncProtocol, ControlMessages) {
  base::DictValue ack = FlushAck("r1", "personal", "github.com", true);
  EXPECT_EQ("FlushAck", *ack.FindString("tag"));
  EXPECT_EQ("r1", *ack.FindString("requestId"));
  EXPECT_EQ(true, ack.FindBool("flushed"));

  base::DictValue ok = CommandResponse("c1", base::Value(5));
  EXPECT_EQ("CommandResponse", *ok.FindString("tag"));
  EXPECT_EQ(true, ok.FindBool("ok"));
  EXPECT_EQ(5, ok.FindInt("result"));
  base::DictValue failed =
      CommandResponse("c2", base::unexpected(std::string("nope")));
  EXPECT_EQ(false, failed.FindBool("ok"));
  EXPECT_EQ("nope", *failed.FindString("error"));
  EXPECT_FALSE(failed.contains("result"));

  auto flush = ParseFlushRequest(Json(
      R"({"tag":"FlushRequest","requestId":"f","vaultId":"v","siteKey":"a.com"})"));
  ASSERT_TRUE(flush);
  EXPECT_EQ("a.com", flush->site_key);
  EXPECT_FALSE(ParseFlushRequest(Json(R"({"tag":"FlushRequest"})")));

  auto applied = ParseSiteBundleApplied(Json(
      R"({"tag":"SiteBundleApplied","vaultId":"v","siteKey":"a.com",
          "epoch":9,"nodeId":"n","conflictId":"c"})"));
  ASSERT_TRUE(applied);
  EXPECT_EQ(9, applied->epoch);
  EXPECT_EQ("c", applied->conflict_id);
}

TEST(SquishySyncProtocol, WelcomeAndSpaces) {
  auto welcome = ParseWelcome(Json(R"({
    "tag": "Welcome", "protocolVersion": 1, "nodeId": "node",
    "deviceName": "Desk", "acceptedCapabilities": ["site-bundles"],
    "vaults": [{"vaultId": "personal", "name": "Personal"},
               {"vaultId": "bad id"}]})"));
  ASSERT_TRUE(welcome);
  EXPECT_EQ("node", welcome->node_id);
  ASSERT_EQ(1u, welcome->vault_ids.size());
  EXPECT_EQ("personal", welcome->vault_ids[0]);
  EXPECT_TRUE(welcome->local_sites.empty());
  EXPECT_FALSE(ParseWelcome(Json(R"({"protocolVersion": 2, "nodeId": "n"})")));

  // Only whole site keys count: a host or a typo must not protect less than
  // it seems to.
  welcome = ParseWelcome(Json(R"({
    "tag": "Welcome", "protocolVersion": 1, "nodeId": "node",
    "localSites": ["google.com", "google.co.uk", "mail.google.com", "", 7]})"));
  ASSERT_TRUE(welcome);
  EXPECT_EQ((std::set<std::string>{"google.co.uk", "google.com"}),
            welcome->local_sites);

  // Space and context ids are the v4 UUIDs the vault mints.
  const std::string context = "0f8fad5b-d9cb-469f-a165-70867728950e";
  SpaceMetadata space{context,   context, "work-vault", "Work", "briefcase",
                      "#4f46e5", 10};
  SpaceMetadata invalid = space;
  invalid.context_id = "work";
  base::DictValue update =
      SpaceMetadataUpdate(3, base::ListValue()
                                 .Append(SpaceToJson(space))
                                 .Append(SpaceToJson(invalid)));
  EXPECT_EQ("SpaceMetadataUpdate", *update.FindString("tag"));
  auto parsed = ParseSpaces(update);
  ASSERT_TRUE(parsed);
  EXPECT_EQ(3, parsed->first);
  ASSERT_EQ(1u, parsed->second.size());
  EXPECT_EQ(context, parsed->second[0].context_id);
  EXPECT_EQ("work-vault", parsed->second[0].vault_id);
  EXPECT_EQ("briefcase", parsed->second[0].icon);
}

// Item deltas -----------------------------------------------------------------

TEST(SquishySyncProtocol, HistoryDeltaHasTheDaemonsItemShape) {
  // src/items.rs HistoryItem and protocol.rs ItemRef, as extension/items.js
  // sends them.
  const double visited = 1765900000123.456;
  base::DictValue delta = HistoryDelta(
      "personal", "native-items-1",
      base::ListValue().Append(HistoryUpsert(
          {"https://a.example/x#frag", "A page", visited, 3}, 1765900000999)),
      base::ListValue().Append(
          ItemTombstone("https://b.example/gone", 1765900001000)));
  EXPECT_EQ("HistoryDelta", *delta.FindString("tag"));
  EXPECT_EQ("personal", *delta.FindString("vaultId"));
  EXPECT_EQ("native-items-1", *delta.FindString("requestId"));
  EXPECT_FALSE(delta.contains("visits"));
  const base::DictValue& upsert = delta.FindList("upserts")->front().GetDict();
  EXPECT_EQ("https://a.example/x#frag", *upsert.FindString("url"));
  EXPECT_EQ("A page", *upsert.FindString("title"));
  EXPECT_EQ(visited, upsert.FindDouble("lastVisitTime"));
  EXPECT_EQ(3, upsert.FindDouble("visitCount"));
  EXPECT_EQ(1765900000999, upsert.FindDouble("hlc"));
  EXPECT_FALSE(upsert.contains("visitedAt"));
  const base::DictValue& tombstone =
      delta.FindList("deletes")->front().GetDict();
  EXPECT_EQ("https://b.example/gone", *tombstone.FindString("id"));
  EXPECT_EQ("https://b.example/gone", *tombstone.FindString("itemKey"));
  // `url` would be a second alias of `id` for the daemon's ItemRef.
  EXPECT_FALSE(tombstone.contains("url"));
  EXPECT_EQ(1765900001000, tombstone.FindDouble("deletedAt"));

  // HLCs and counts are integer tokens on the wire (i64 in the daemon).
  const std::string json = EncodeClientMessage(delta).value();
  EXPECT_NE(std::string::npos, json.find(R"("hlc":1765900000999)")) << json;
  EXPECT_NE(std::string::npos, json.find(R"("visitCount":3)")) << json;
  EXPECT_NE(std::string::npos, json.find(R"("deletedAt":1765900001000)"))
      << json;
  // A visit always counts once.
  EXPECT_EQ(1, HistoryUpsert({"https://a.example/", "", 1, 0}, 1)
                   .FindDouble("visitCount"));
}

TEST(SquishySyncProtocol, BookmarksDeltaHasTheExtensionsItemShape) {
  const BookmarkItem item{"5c3a1b2e-9f0d-4c6e-8a7b-1d2e3f4a5b6c", "Docs",
                          "https://docs.example/", "Bookmarks bar / Work"};
  base::DictValue delta = BookmarksDelta(
      "personal", "native-items-2",
      base::ListValue().Append(BookmarkUpsert(item, 1765900000000)),
      base::ListValue().Append(ItemTombstone("ext-device:42", 1765900000000)));
  EXPECT_EQ("BookmarksDelta", *delta.FindString("tag"));
  EXPECT_FALSE(delta.contains("roots"));
  EXPECT_FALSE(delta.contains("baseRevision"));
  const base::DictValue& upsert = delta.FindList("upserts")->front().GetDict();
  EXPECT_EQ(item.id, *upsert.FindString("id"));
  EXPECT_EQ("Docs", *upsert.FindString("title"));
  EXPECT_EQ("https://docs.example/", *upsert.FindString("url"));
  EXPECT_EQ("Bookmarks bar / Work", *upsert.FindString("folder"));
  EXPECT_EQ(1765900000000, upsert.FindDouble("hlc"));
  EXPECT_EQ(1765900000000, upsert.FindDouble("updatedAt"));
  // The position is no part of an item: two clients would fight over it.
  EXPECT_FALSE(upsert.contains("index"));
  EXPECT_FALSE(upsert.contains("parentId"));
  // A removal names the item by the id the daemon and the extension know.
  const base::DictValue& tombstone =
      delta.FindList("deletes")->front().GetDict();
  EXPECT_EQ("ext-device:42", *tombstone.FindString("id"));
  EXPECT_EQ("ext-device:42", *tombstone.FindString("itemKey"));
}

TEST(SquishySyncProtocol, ItemTextIsCleanedLikeTheExtension) {
  // One space per run of control characters; other spaces stay, as in JS.
  EXPECT_EQ("a b  c", CleanItemText("  a\n\r\tb\x01\x02 c  "));
  EXPECT_EQ("tab", CleanItemText("\ttab\t"));
  EXPECT_EQ("", CleanItemText("\n\n"));
  EXPECT_EQ("x y", CleanItemText("x\xc2\x85y"));  // U+0085 is C1.
  // Cut at a byte limit, never inside a UTF-8 sequence.
  EXPECT_EQ("ab", CleanItemText("ab\xc3\xa9", 3));
  EXPECT_EQ("ab\xc3\xa9", CleanItemText("ab\xc3\xa9", 4));
  EXPECT_EQ(kMaxItemTextBytes,
            CleanItemText(std::string(5000, 'x')).size());
}

TEST(SquishySyncProtocol, OnlyWebUrlsAreItems) {
  EXPECT_TRUE(IsSyncableItemUrl(GURL("https://a.example/path?q#f")));
  EXPECT_TRUE(IsSyncableItemUrl(GURL("http://127.0.0.1:8080/")));
  EXPECT_FALSE(IsSyncableItemUrl(GURL("javascript:alert(1)")));
  EXPECT_FALSE(IsSyncableItemUrl(GURL("chrome://settings")));
  EXPECT_FALSE(IsSyncableItemUrl(GURL("file:///etc/passwd")));
  EXPECT_FALSE(IsSyncableItemUrl(GURL("https://user:pw@a.example/")));
  EXPECT_FALSE(IsSyncableItemUrl(GURL("not a url")));
  EXPECT_FALSE(IsSyncableItemUrl(
      GURL("https://a.example/" + std::string(kMaxItemUrlBytes, 'x'))));
  EXPECT_TRUE(IsTakeoverUrl(GURL("http://127.0.0.1:7337/v1/takeover/abc#tok")));
  EXPECT_TRUE(IsTakeoverUrl(GURL("http://localhost:7337/v1/takeover/abc")));
  EXPECT_TRUE(IsTakeoverUrl(GURL("http://[::1]:7337/v1/takeover/abc")));
  EXPECT_TRUE(IsTakeoverUrl(GURL("http://127.0.0.1:7337/v1/remote-takeover/abc#tok")));
  EXPECT_TRUE(IsTakeoverUrl(GURL("http://localhost:7337/v1/remote-takeover/abc")));
  EXPECT_FALSE(IsTakeoverUrl(GURL("https://example.com/v1/takeover/abc")));
  EXPECT_FALSE(IsTakeoverUrl(GURL("https://example.com/v1/remote-takeover/abc")));
  EXPECT_FALSE(IsSyncableItemUrl(
      GURL("http://127.0.0.1:7337/v1/takeover/abc#sq_takeover_secret")));
  EXPECT_FALSE(IsSyncableItemUrl(
      GURL("http://localhost:7337/v1/takeover/abc#sq_takeover_secret")));
  EXPECT_FALSE(IsSyncableItemUrl(
      GURL("http://127.0.0.1:7337/v1/remote-takeover/abc#sq_takeover_secret")));
  EXPECT_TRUE(IsValidItemId("ext-device:42"));
  EXPECT_FALSE(IsValidItemId(""));
  EXPECT_FALSE(IsValidItemId("  "));
  EXPECT_FALSE(IsValidItemId(std::string(kMaxItemIdBytes + 1, 'i')));
  EXPECT_FALSE(IsValidItemId("a\nb"));
}

TEST(SquishySyncProtocol, FolderPathsMatchItemsJs) {
  EXPECT_EQ("Bookmarks bar / Work / Docs",
            JoinFolderPath({"Bookmarks bar", "Work", "Docs"}));
  EXPECT_EQ("Other bookmarks", JoinFolderPath({"Other bookmarks"}));
  EXPECT_EQ((std::vector<std::string>{"Bookmarks bar", "Work", "Docs"}),
            SplitFolderPath("Bookmarks bar / Work / Docs"));
  EXPECT_TRUE(SplitFolderPath("").empty());

  const std::vector<std::string> local = {"Bookmarks bar", "Other bookmarks",
                                          "Mobile bookmarks"};
  EXPECT_EQ(BookmarkRoot::kBookmarkBar,
            MatchBookmarkRoot("Bookmarks bar", local));
  // macOS capitalizes; Firefox has a toolbar; the legacy format had ids.
  EXPECT_EQ(BookmarkRoot::kBookmarkBar,
            MatchBookmarkRoot("Bookmarks Bar", local));
  EXPECT_EQ(BookmarkRoot::kBookmarkBar,
            MatchBookmarkRoot("Bookmarks Toolbar", local));
  EXPECT_EQ(BookmarkRoot::kOther, MatchBookmarkRoot("Other Bookmarks", local));
  EXPECT_EQ(BookmarkRoot::kMobile, MatchBookmarkRoot("synced", local));
  // A localized browser's own titles name its roots.
  EXPECT_EQ(BookmarkRoot::kOther,
            MatchBookmarkRoot("Weitere Lesezeichen",
                              {"Lesezeichenleiste", "Weitere Lesezeichen",
                               "Mobile Lesezeichen"}));
  EXPECT_FALSE(MatchBookmarkRoot("Work", local));
}

TEST(SquishySyncProtocol, BookmarkDiffsFindEditsAndRemovals) {
  const BookmarkItem kept{"kept", "Kept", "https://kept.example/",
                          "Bookmarks bar"};
  const BookmarkItem edited{"edited", "New title", "https://e.example/",
                            "Bookmarks bar"};
  BookmarkItem was = edited;
  was.title = "Old title";
  const BookmarkItem added{"added", "Added", "https://a.example/",
                           "Other bookmarks"};
  BookmarkItem moved = kept;
  moved.folder = "Other bookmarks";
  EXPECT_NE(BookmarkDigest(kept), BookmarkDigest(moved));
  EXPECT_NE(BookmarkDigest(edited), BookmarkDigest(was));

  const std::map<std::string, std::string> synced = {
      {"kept", BookmarkDigest(kept)},
      {"edited", BookmarkDigest(was)},
      {"removed", BookmarkDigest({"removed", "R", "https://r.example/", ""})},
  };
  const std::map<std::string, BookmarkItem> current = {
      {"kept", kept}, {"edited", edited}, {"added", added}};
  const BookmarkChanges changes = DiffBookmarks(synced, current);
  EXPECT_EQ((std::vector<std::string>{"added", "edited"}), changes.upserts);
  EXPECT_EQ((std::vector<std::string>{"removed"}), changes.deletes);
  EXPECT_TRUE(DiffBookmarks(synced, {{"kept", kept},
                                     {"edited", was},
                                     {"removed",
                                      {"removed", "R", "https://r.example/",
                                       ""}}})
                  .upserts.empty());
}

TEST(SquishySyncProtocol, ParsesTheDaemonsHistorySync) {
  // Hub::sync_items(): items are src/items.rs HistoryItem values, deletes
  // ItemDeleteNotice.
  auto sync = ParseItemsSync(Json(R"json({
    "tag": "HistorySync", "vaultId": "personal", "cursor": 1765900000500,
    "full": true, "more": false,
    "items": [
      {"url": "https://a.example/x", "title": "A\nB", "lastVisitTime":
       1765900000123.5, "visitCount": 4, "updatedAt": 1765900000400,
       "device": "ext"},
      {"url": "javascript:alert(1)", "lastVisitTime": 1},
      {"url": "https://no-time.example/"},
      {"url": "HTTPS://Upper.Example/p", "lastVisitTime": 5}
    ],
    "deletes": [
      {"id": "https://gone.example/", "updatedAt": 1765900000450,
       "device": "ext"},
      {"id": "chrome://history"},
      "https://string.example/"
    ]})json"));
  ASSERT_TRUE(sync);
  EXPECT_FALSE(sync->is_bookmarks);
  EXPECT_EQ("personal", sync->vault_id);
  EXPECT_EQ(1765900000500, sync->cursor);
  EXPECT_TRUE(sync->full);
  EXPECT_FALSE(sync->more);
  ASSERT_EQ(2u, sync->history.size());
  EXPECT_EQ((HistoryItem{"https://a.example/x", "A B", 1765900000123.5, 4}),
            sync->history[0]);
  // Canonical, as Chromium's history keys URLs.
  EXPECT_EQ("https://upper.example/p", sync->history[1].url);
  ASSERT_EQ(2u, sync->deletes.size());
  EXPECT_EQ("https://gone.example/", sync->deletes[0].id);
  EXPECT_EQ(1765900000450, sync->deletes[0].updated_at);
  EXPECT_EQ("https://string.example/", sync->deletes[1].id);
  EXPECT_EQ(0, sync->deletes[1].updated_at);

  auto paged = ParseItemsSync(Json(
      R"({"tag": "HistorySync", "vaultId": "work", "more": true})"));
  ASSERT_TRUE(paged);
  EXPECT_TRUE(paged->more);
  EXPECT_FALSE(paged->cursor);
  EXPECT_TRUE(paged->history.empty());

  EXPECT_FALSE(ParseItemsSync(Json(R"({"tag": "HistorySync"})")));
  EXPECT_FALSE(ParseItemsSync(
      Json(R"({"tag": "HistorySync", "vaultId": "bad id"})")));
  EXPECT_FALSE(ParseItemsSync(
      Json(R"({"tag": "SiteBundleUpdate", "vaultId": "personal"})")));
}

TEST(SquishySyncProtocol, ParsesTheDaemonsBookmarksSync) {
  auto sync = ParseItemsSync(Json(R"json({
    "tag": "BookmarksSync", "vaultId": "personal", "cursor": 77,
    "more": true,
    "items": [
      {"id": "ext-device:42", "title": "Extension pages marker",
       "url": "http://pages.localhost:8080/extension-bookmark",
       "folder": "Other bookmarks", "index": 0, "isFolder": false,
       "updatedAt": 70, "device": "ext"},
      {"id": "bookmark_bar", "title": "Bookmarks bar", "isFolder": true},
      {"id": "folder-uuid", "title": "Work", "parentId": "bookmark_bar",
       "isFolder": true},
      {"id": "js", "title": "Bookmarklet", "url": "javascript:void(0)"},
      {"id": "", "url": "https://no-id.example/"},
      {"id": "legacy", "title": "Legacy", "url": "https://legacy.example/",
       "parentId": "bookmark_bar"}
    ],
    "deletes": [{"id": "native-uuid", "updatedAt": 76}, {"id": ""}]})json"));
  ASSERT_TRUE(sync);
  EXPECT_TRUE(sync->is_bookmarks);
  EXPECT_EQ(77, sync->cursor);
  EXPECT_TRUE(sync->more);
  ASSERT_EQ(2u, sync->bookmarks.size());
  EXPECT_EQ((BookmarkItem{"ext-device:42", "Extension pages marker",
                          "http://pages.localhost:8080/extension-bookmark",
                          "Other bookmarks"}),
            sync->bookmarks[0].item);
  EXPECT_EQ(70, sync->bookmarks[0].updated_at);
  // A bookmark without a folder path belongs in the bookmark bar.
  EXPECT_EQ("", sync->bookmarks[1].item.folder);
  ASSERT_EQ(1u, sync->deletes.size());
  EXPECT_EQ("native-uuid", sync->deletes[0].id);
  EXPECT_EQ(76, sync->deletes[0].updated_at);
}

TEST(SquishySyncProtocol, ParsesItemAcksAndErrors) {
  auto ack = ParseItemsReply(Json(R"({"tag": "Ack", "for": "HistoryDelta",
      "vaultId": "personal", "upserted": 1, "deleted": 0,
      "requestId": "native-items-7"})"));
  ASSERT_TRUE(ack);
  EXPECT_TRUE(ack->ok);
  EXPECT_EQ("native-items-7", ack->request_id);
  EXPECT_TRUE(ParseItemsReply(Json(
      R"({"tag": "Ack", "for": "BookmarksDelta", "requestId": "r"})")));
  // Another message's Ack, or one without the request id, is not ours.
  EXPECT_FALSE(ParseItemsReply(Json(
      R"({"tag": "Ack", "for": "SpaceMetadataUpdate", "requestId": "r"})")));
  EXPECT_FALSE(
      ParseItemsReply(Json(R"({"tag": "Ack", "for": "HistoryDelta"})")));
  auto error = ParseItemsReply(Json(R"({"tag": "Error", "code":
      "invalid_message", "message": "Bookmark url must not be empty",
      "requestId": "native-items-8"})"));
  ASSERT_TRUE(error);
  EXPECT_FALSE(error->ok);
  EXPECT_EQ("invalid_message", error->code);
  EXPECT_FALSE(ParseItemsReply(
      Json(R"({"tag": "Error", "code": "vault_deleted"})")));
}

TEST(SquishySyncProtocol, CursorsAreSentPerBoundVault) {
  const base::DictValue saved = Json(R"({
    "personal": {"history": 1765900000500, "bookmarks": 1765900000400,
                 "junk": 3},
    "work": {"history": 12.0},
    "detached": {"history": 99},
    "broken": 5,
    "negative": {"history": -1}})");
  const base::DictValue cursors =
      ItemCursors(saved, {{"default", "personal"},
                          {"0f8fad5b-d9cb-469f-a165-70867728950e", "work"},
                          {"another-space", "personal"},
                          {"x", "broken"},
                          {"y", "negative"}});
  EXPECT_EQ(2u, cursors.size());
  const base::DictValue* personal = cursors.FindDict("personal");
  ASSERT_TRUE(personal);
  EXPECT_EQ(2u, personal->size());
  EXPECT_EQ(1765900000500, personal->FindDouble("history"));
  EXPECT_EQ(1765900000400, personal->FindDouble("bookmarks"));
  ASSERT_TRUE(cursors.FindDict("work"));
  EXPECT_EQ(12, cursors.FindDict("work")->FindDouble("history"));
  // Integer tokens: the daemon reads them as i64.
  const std::string json =
      EncodeClientMessage(Hello("c", "d", {{"default", "personal"}}, cursors))
          .value();
  EXPECT_NE(std::string::npos,
            json.find(R"("history":1765900000500)")) << json;
  EXPECT_NE(std::string::npos, json.find(R"("work":{"history":12})"))
      << json;
}

}  // namespace
}  // namespace squishy_sync::v1
