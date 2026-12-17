// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/executor/squishy_sync/sync_cookies.h"

#include <map>
#include <tuple>
#include <utility>

#include "base/strings/strcat.h"
#include "base/strings/string_util.h"
#include "base/time/time.h"
#include "net/base/ip_address.h"
#include "net/cookies/canonical_cookie.h"
#include "net/cookies/cookie_constants.h"
#include "url/gurl.h"

namespace squishy_sync {

bool CookieKey::operator<(const CookieKey& other) const {
  return std::tie(domain, path, name, domain_scoped) <
         std::tie(other.domain, other.path, other.name, other.domain_scoped);
}

std::string BareCookieDomain(std::string_view domain) {
  if (!domain.empty() && domain.front() == '.') {
    domain.remove_prefix(1);
  }
  return base::ToLowerASCII(domain);
}

bool IsDomainScopable(std::string_view bare_domain) {
  if (bare_domain.size() >= 2 && bare_domain.front() == '[' &&
      bare_domain.back() == ']') {
    bare_domain = bare_domain.substr(1, bare_domain.size() - 2);
  }
  net::IPAddress address;
  return !address.AssignFromIPLiteral(bare_domain);
}

CookieKey KeyOfCookie(const net::CanonicalCookie& cookie) {
  std::string domain = BareCookieDomain(cookie.Domain());
  const bool domain_scoped =
      cookie.IsDomainCookie() && IsDomainScopable(domain);
  return CookieKey{std::move(domain), cookie.Path(), cookie.Name(),
                   domain_scoped};
}

bool IsSyncableCookie(const net::CanonicalCookie& cookie) {
  return !(cookie.Name().empty() && cookie.Value().empty()) &&
         cookie.Name().size() <= 256 &&
         cookie.Value().size() <= 8192 && !cookie.Domain().empty() &&
         cookie.DomainWithoutDot().size() <= 253 &&
         cookie.Path().starts_with('/') && cookie.Path().size() <= 1024 &&
         !cookie.IsPartitioned();
}

base::DictValue CookieToJson(const net::CanonicalCookie& cookie) {
  base::DictValue json;
  json.Set("name", cookie.Name());
  json.Set("value", cookie.Value());
  json.Set("domain", BareCookieDomain(cookie.Domain()));
  json.Set("path", cookie.Path());
  if (cookie.IsPersistent()) {
    json.Set("expires", cookie.ExpiryDate().InMillisecondsFSinceUnixEpoch());
  }
  json.Set("httpOnly", cookie.IsHttpOnly());
  json.Set("secure", cookie.SecureAttribute());
  switch (cookie.SameSite()) {
    case net::CookieSameSite::STRICT_MODE:
      json.Set("sameSite", "Strict");
      break;
    case net::CookieSameSite::LAX_MODE:
      json.Set("sameSite", "Lax");
      break;
    case net::CookieSameSite::NO_RESTRICTION:
      json.Set("sameSite", "None");
      break;
    case net::CookieSameSite::UNSPECIFIED:
      break;
  }
  json.Set("hostOnly", cookie.IsHostCookie());
  return json;
}

base::expected<std::unique_ptr<net::CanonicalCookie>, std::string>
CookieFromJson(const base::DictValue& json) {
  const std::string* name = json.FindString("name");
  const std::string* value = json.FindString("value");
  const std::string* domain_field = json.FindString("domain");
  // A nameless cookie is valid when it has a value (`Set-Cookie: token`).
  if (!name || !value || (name->empty() && value->empty()) || !domain_field ||
      domain_field->empty()) {
    return base::unexpected(
        std::string("A cookie needs a name or a value, and a domain"));
  }
  const std::string* path_field = json.FindString("path");
  const std::string path =
      path_field && !path_field->empty() ? *path_field : std::string("/");
  const bool secure = json.FindBool("secure").value_or(false);
  const bool http_only = json.FindBool("httpOnly").value_or(false);
  const std::string host = BareCookieDomain(*domain_field);
  if (host.empty()) {
    return base::unexpected(std::string("A cookie needs a domain"));
  }
  // Chromium stores Domain on an IP literal as host-only, and a ".1.2.3.4"
  // Domain attribute does not canonicalize: never ask for one.
  const bool host_only =
      json.FindBool("hostOnly").value_or(false) || !IsDomainScopable(host);

  net::CookieSameSite same_site = net::CookieSameSite::UNSPECIFIED;
  if (const std::string* name_of_same_site = json.FindString("sameSite")) {
    if (*name_of_same_site == "Strict") {
      same_site = net::CookieSameSite::STRICT_MODE;
    } else if (*name_of_same_site == "Lax") {
      same_site = net::CookieSameSite::LAX_MODE;
    } else if (*name_of_same_site == "None") {
      same_site = net::CookieSameSite::NO_RESTRICTION;
    }
  }

  base::Time expires;
  if (std::optional<double> expires_ms = json.FindDouble("expires")) {
    expires = base::Time::FromMillisecondsSinceUnixEpoch(*expires_ms);
    if (expires.is_null()) {
      expires = base::Time::UnixEpoch();
    }
  }

  // The checks of net/cookies/canonical_cookie.cc CreateSanitizedCookie():
  // an empty domain makes a host-only cookie for the URL's host.
  const GURL url(base::StrCat({secure ? "https://" : "http://", host}));
  std::unique_ptr<net::CanonicalCookie> cookie =
      net::CanonicalCookie::CreateSanitizedCookie(
          url, *name, *value, host_only ? std::string() : "." + host, path,
          /*creation_time=*/base::Time::Now(), expires,
          /*last_access_time=*/base::Time(), secure, http_only, same_site,
          net::CookiePriority::COOKIE_PRIORITY_MEDIUM,
          /*partition_key=*/std::nullopt, /*status=*/nullptr);
  if (!cookie) {
    return base::unexpected(
        base::StrCat({"Cookie '", *name, "' on ", host, " is invalid"}));
  }
  return cookie;
}

std::optional<CookieKey> CookieKeyFromJson(const base::DictValue& json) {
  const std::string* domain = json.FindString("domain");
  const std::string* path = json.FindString("path");
  const std::string* name = json.FindString("name");
  if (!domain || !name) {
    return std::nullopt;
  }
  std::string bare = BareCookieDomain(*domain);
  if (bare.empty()) {
    return std::nullopt;
  }
  const bool domain_scoped =
      !json.FindBool("hostOnly").value_or(false) && IsDomainScopable(bare);
  return CookieKey{std::move(bare),
                   path && !path->empty() ? *path : std::string("/"), *name,
                   domain_scoped};
}

CookieApplyPlan::CookieApplyPlan() = default;
CookieApplyPlan::CookieApplyPlan(CookieApplyPlan&&) = default;
CookieApplyPlan& CookieApplyPlan::operator=(CookieApplyPlan&&) = default;
CookieApplyPlan::~CookieApplyPlan() = default;

CookieApplyPlan PlanCookieApply(
    const net::CookieList& jar,
    const std::vector<std::unique_ptr<net::CanonicalCookie>>& incoming,
    base::FunctionRef<bool(const net::CanonicalCookie&)> in_scope) {
  std::map<CookieKey, const net::CanonicalCookie*> pending;
  for (const auto& cookie : incoming) {
    pending[KeyOfCookie(*cookie)] = cookie.get();
  }
  CookieApplyPlan plan;
  for (const net::CanonicalCookie& local : jar) {
    if (!in_scope(local)) {
      continue;
    }
    const auto it = pending.find(KeyOfCookie(local));
    if (it == pending.end()) {
      plan.removals.push_back(local);
    } else if (local.IsEquivalent(*it->second) &&
               local.IsWebEquivalentTo(*it->second) &&
               local.Value() == it->second->Value()) {
      pending.erase(it);
    }
  }
  for (const auto& [key, cookie] : pending) {
    plan.writes.push_back(cookie);
  }
  return plan;
}

}  // namespace squishy_sync
