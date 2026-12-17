// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/executor/squishy_sync/sync_cookies.h"

#include <memory>
#include <ostream>
#include <string>
#include <utility>
#include <vector>

#include "base/json/json_reader.h"
#include "base/strings/strcat.h"
#include "base/time/time.h"
#include "net/cookies/canonical_cookie.h"
#include "net/cookies/cookie_constants.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "url/gurl.h"

namespace squishy_sync {

void PrintTo(const CookieKey& key, std::ostream* os) {
  *os << "{" << key.domain << ", " << key.path << ", " << key.name << ", "
      << (key.domain_scoped ? "domain" : "host-only") << "}";
}

namespace {

// A cookie as Chromium stores it after `Set-Cookie` from https://`host`:
// host-only when `domain` is empty, else Domain=`domain`.
std::unique_ptr<net::CanonicalCookie> Stored(const std::string& host,
                                             const std::string& name,
                                             const std::string& value,
                                             const std::string& domain = "",
                                             const std::string& path = "/") {
  // One expiry for every cookie, so equal cookies are web-equivalent.
  static const base::Time expiry = base::Time::Now() + base::Days(30);
  return net::CanonicalCookie::CreateSanitizedCookie(
      GURL("https://" + host), name, value, domain, path, base::Time::Now(),
      expiry, base::Time(), /*secure=*/true,
      /*http_only=*/false, net::CookieSameSite::LAX_MODE,
      net::COOKIE_PRIORITY_DEFAULT, std::nullopt, nullptr);
}

base::DictValue Json(std::string_view text) {
  return base::JSONReader::ReadDict(text, base::JSON_PARSE_RFC).value();
}

// The site filter of SquishySyncService: example.com's cookies only.
constexpr auto InScope = [](const net::CanonicalCookie& cookie) -> bool {
  return IsSyncableCookie(cookie) &&
         cookie.DomainWithoutDot().ends_with("example.com");
};

std::vector<std::string> Values(const std::vector<net::CanonicalCookie>& list) {
  std::vector<std::string> values;
  for (const net::CanonicalCookie& cookie : list) {
    values.push_back(cookie.Value());
  }
  return values;
}

std::vector<std::string> Values(
    const std::vector<const net::CanonicalCookie*>& list) {
  std::vector<std::string> values;
  for (const net::CanonicalCookie* cookie : list) {
    values.push_back(cookie->Value());
  }
  return values;
}

TEST(SquishySyncCookies, HostOnlyAndDomainCookiesOfOneNameAreTwoKeys) {
  auto host = Stored("app.example.com", "sid", "host");
  auto domain = Stored("app.example.com", "sid", "domain", "app.example.com");
  ASSERT_TRUE(host);
  ASSERT_TRUE(domain);
  ASSERT_TRUE(host->IsHostCookie());
  ASSERT_TRUE(domain->IsDomainCookie());

  const CookieKey host_key = KeyOfCookie(*host);
  const CookieKey domain_key = KeyOfCookie(*domain);
  EXPECT_EQ("app.example.com", host_key.domain);
  EXPECT_EQ("app.example.com", domain_key.domain);
  EXPECT_FALSE(host_key.domain_scoped);
  EXPECT_TRUE(domain_key.domain_scoped);
  EXPECT_FALSE(host_key == domain_key);
  EXPECT_TRUE(host_key < domain_key || domain_key < host_key);

  // The legacy wire shape keeps the scope through a round trip.
  for (const auto* cookie : {host.get(), domain.get()}) {
    auto parsed = CookieFromJson(CookieToJson(*cookie));
    ASSERT_TRUE(parsed.has_value()) << parsed.error();
    EXPECT_EQ(cookie->Domain(), (*parsed)->Domain());
    EXPECT_EQ(KeyOfCookie(*cookie), KeyOfCookie(**parsed));
  }
}

TEST(SquishySyncCookies, NamelessCookiesWithAValueAreValid) {
  auto nameless = Stored("app.example.com", "", "opaque");
  ASSERT_TRUE(nameless);
  EXPECT_TRUE(IsSyncableCookie(*nameless));
  EXPECT_EQ("", KeyOfCookie(*nameless).name);

  auto parsed = CookieFromJson(CookieToJson(*nameless));
  ASSERT_TRUE(parsed.has_value()) << parsed.error();
  EXPECT_EQ("", (*parsed)->Name());
  EXPECT_EQ("opaque", (*parsed)->Value());
  EXPECT_TRUE((*parsed)->IsHostCookie());

  EXPECT_FALSE(CookieFromJson(Json(R"({"name": "", "value": "",
      "domain": "app.example.com", "hostOnly": true})"))
                   .has_value());
  EXPECT_FALSE(
      CookieFromJson(Json(R"({"value": "v", "domain": "a.example.com"})"))
          .has_value());
  EXPECT_FALSE(
      CookieFromJson(Json(R"({"name": "n", "value": "v", "domain": "."})"))
          .has_value());
}

TEST(SquishySyncCookies, IpLiteralCookiesAreHostOnly) {
  EXPECT_FALSE(IsDomainScopable("127.0.0.1"));
  EXPECT_FALSE(IsDomainScopable("[::1]"));
  EXPECT_FALSE(IsDomainScopable("::1"));
  EXPECT_FALSE(IsDomainScopable("[2001:db8::1]"));
  EXPECT_TRUE(IsDomainScopable("example.com"));
  EXPECT_TRUE(IsDomainScopable("localhost"));
  EXPECT_TRUE(IsDomainScopable("1.2.3.4.example"));

  for (const char* host : {"127.0.0.1", "[::1]"}) {
    SCOPED_TRACE(host);
    auto stored = Stored(host, "sid", "v");
    ASSERT_TRUE(stored);
    EXPECT_EQ(host, stored->Domain());
    EXPECT_TRUE(IsSyncableCookie(*stored));
    EXPECT_FALSE(KeyOfCookie(*stored).domain_scoped);

    // A peer that says hostOnly:false, with or without a leading dot, still
    // writes Chromium's host-only cookie of the same key.
    for (const std::string& domain :
         {std::string(host), base::StrCat({".", host})}) {
      base::DictValue json;
      json.Set("name", "sid");
      json.Set("value", "v");
      json.Set("domain", domain);
      json.Set("path", "/");
      json.Set("secure", true);
      json.Set("hostOnly", false);
      auto parsed = CookieFromJson(json);
      ASSERT_TRUE(parsed.has_value()) << domain << ": " << parsed.error();
      EXPECT_TRUE((*parsed)->IsHostCookie());
      EXPECT_EQ(host, (*parsed)->Domain());
      EXPECT_EQ(KeyOfCookie(*stored), KeyOfCookie(**parsed));
      EXPECT_EQ(KeyOfCookie(*stored), CookieKeyFromJson(json));
    }
  }
}

TEST(SquishySyncCookies, DeletionKeysMatchTheSidecar) {
  auto host = Stored("app.example.com", "sid", "host");
  auto domain = Stored("app.example.com", "sid", "domain", "app.example.com");
  EXPECT_EQ(KeyOfCookie(*host), CookieKeyFromJson(Json(R"({"name": "sid",
      "domain": "app.example.com", "path": "/", "hostOnly": true})")));
  EXPECT_EQ(KeyOfCookie(*domain), CookieKeyFromJson(Json(R"({"name": "sid",
      "domain": ".app.example.com", "path": "/", "hostOnly": false})")));
  // sq's CookieDelete defaults: hostOnly false, path "/".
  EXPECT_EQ(KeyOfCookie(*domain), CookieKeyFromJson(Json(R"({"name": "sid",
      "domain": "APP.example.com"})")));
  EXPECT_EQ(KeyOfCookie(*Stored("app.example.com", "", "opaque")),
            CookieKeyFromJson(Json(R"({"name": "",
      "domain": "app.example.com", "path": "/", "hostOnly": true})")));
  EXPECT_FALSE(CookieKeyFromJson(Json(R"({"domain": "app.example.com"})")));
  EXPECT_FALSE(CookieKeyFromJson(Json(R"({"name": "a", "domain": ""})")));
}

TEST(SquishySyncCookies, ApplyKeepsBothScopesOfOneName) {
  net::CookieList jar;
  jar.push_back(*Stored("app.example.com", "sid", "host"));
  jar.push_back(*Stored("app.example.com", "sid", "domain", "app.example.com"));
  jar.push_back(*Stored("other.test", "sid", "elsewhere"));

  // The same jar arriving back: nothing to do.
  std::vector<std::unique_ptr<net::CanonicalCookie>> same;
  same.push_back(Stored("app.example.com", "sid", "domain", "app.example.com"));
  same.push_back(Stored("app.example.com", "sid", "host"));
  CookieApplyPlan plan = PlanCookieApply(jar, same, InScope);
  EXPECT_TRUE(plan.removals.empty()) << ::testing::PrintToString(
      Values(plan.removals));
  EXPECT_TRUE(plan.writes.empty())
      << ::testing::PrintToString(Values(plan.writes));

  // A logout of the host-only cookie removes only that one.
  std::vector<std::unique_ptr<net::CanonicalCookie>> domain_only;
  domain_only.push_back(
      Stored("app.example.com", "sid", "domain", "app.example.com"));
  plan = PlanCookieApply(jar, domain_only, InScope);
  EXPECT_EQ(std::vector<std::string>{"host"}, Values(plan.removals));
  EXPECT_TRUE(plan.removals[0].IsHostCookie());
  EXPECT_TRUE(plan.writes.empty());

  // A rotation of the Domain cookie rewrites only that one.
  std::vector<std::unique_ptr<net::CanonicalCookie>> rotated;
  rotated.push_back(Stored("app.example.com", "sid", "host"));
  rotated.push_back(
      Stored("app.example.com", "sid", "rotated", "app.example.com"));
  plan = PlanCookieApply(jar, rotated, InScope);
  EXPECT_TRUE(plan.removals.empty());
  EXPECT_EQ(std::vector<std::string>{"rotated"}, Values(plan.writes));
  EXPECT_TRUE(plan.writes[0]->IsDomainCookie());

  // An empty site removes both and leaves other sites alone.
  plan = PlanCookieApply(jar, {}, InScope);
  EXPECT_EQ((std::vector<std::string>{"host", "domain"}),
            Values(plan.removals));
}

TEST(SquishySyncCookies, ApplyWritesAndDeletesNamelessAndIpCookies) {
  net::CookieList jar;
  jar.push_back(*Stored("app.example.com", "", "old"));
  jar.push_back(*Stored("127.0.0.1", "", "ip-old"));
  jar.push_back(*Stored("[::1]", "sid", "v6"));
  auto all = [](const net::CanonicalCookie& cookie) -> bool {
    return IsSyncableCookie(cookie);
  };

  std::vector<std::unique_ptr<net::CanonicalCookie>> incoming;
  incoming.push_back(Stored("app.example.com", "", "new"));
  incoming.push_back(Stored("[::1]", "sid", "v6"));
  CookieApplyPlan plan = PlanCookieApply(jar, incoming, all);
  EXPECT_EQ(std::vector<std::string>{"ip-old"}, Values(plan.removals));
  EXPECT_EQ(std::vector<std::string>{"new"}, Values(plan.writes));

  // Of two incoming cookies with one key the last wins.
  incoming.push_back(Stored("app.example.com", "", "newer"));
  plan = PlanCookieApply(jar, incoming, all);
  EXPECT_EQ(std::vector<std::string>{"newer"}, Values(plan.writes));
}

}  // namespace
}  // namespace squishy_sync
