// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_EXECUTOR_SQUISHY_SYNC_SYNC_COOKIES_H_
#define CHROME_BROWSER_EXECUTOR_SQUISHY_SYNC_SYNC_COOKIES_H_

#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

#include "base/functional/function_ref.h"
#include "base/types/expected.h"
#include "base/values.h"
#include "net/cookies/canonical_cookie.h"

namespace squishy_sync {

// Match the sidecar key for non-partitioned cookies. A host cookie and a
// Domain cookie can share a bare domain, path and name.
struct CookieKey {
  std::string domain;
  std::string path;
  std::string name;
  bool domain_scoped = false;

  bool operator<(const CookieKey& other) const;
  bool operator==(const CookieKey& other) const = default;
};

// `domain` lowercased, a leading '.' dropped.
std::string BareCookieDomain(std::string_view domain);

// IP literals always have host-only scope.
bool IsDomainScopable(std::string_view bare_domain);

CookieKey KeyOfCookie(const net::CanonicalCookie& cookie);

// Whether the sidecar can hold `cookie`: a name or a value (a nameless,
// value-only cookie is valid, as `Set-Cookie: token` makes one), within every
// wire size limit and not partitioned (CHIPS).
bool IsSyncableCookie(const net::CanonicalCookie& cookie);

// A cookie on the wire: name, value, domain (bare), path, expires (epoch ms,
// absent for a session cookie), httpOnly, secure, sameSite (absent when
// unspecified), hostOnly.
base::DictValue CookieToJson(const net::CanonicalCookie& cookie);

// The inverse: a cookie to store, or why `json` is not a valid wire cookie.
base::expected<std::unique_ptr<net::CanonicalCookie>, std::string>
CookieFromJson(const base::DictValue& json);

// The key of a cookie deletion on the wire ({domain, path, name, hostOnly}).
// `hostOnly` defaults to false and `path` to "/", as sq's CookieDelete.
std::optional<CookieKey> CookieKeyFromJson(const base::DictValue& json);

// Only remove in-scope cookies absent from the incoming jar. Writes point
// into the incoming list, which must outlive the plan.
struct CookieApplyPlan {
  CookieApplyPlan();
  CookieApplyPlan(CookieApplyPlan&&);
  CookieApplyPlan& operator=(CookieApplyPlan&&);
  ~CookieApplyPlan();

  std::vector<net::CanonicalCookie> removals;
  std::vector<const net::CanonicalCookie*> writes;
};
CookieApplyPlan PlanCookieApply(
    const net::CookieList& jar,
    const std::vector<std::unique_ptr<net::CanonicalCookie>>& incoming,
    base::FunctionRef<bool(const net::CanonicalCookie&)> in_scope);

}  // namespace squishy_sync

#endif  // CHROME_BROWSER_EXECUTOR_SQUISHY_SYNC_SYNC_COOKIES_H_
