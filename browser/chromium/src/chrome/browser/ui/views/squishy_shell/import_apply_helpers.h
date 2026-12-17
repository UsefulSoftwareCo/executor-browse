// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_IMPORT_APPLY_HELPERS_H_
#define CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_IMPORT_APPLY_HELPERS_H_

#include <algorithm>
#include <cstddef>
#include <map>
#include <memory>
#include <optional>
#include <set>
#include <string>
#include <utility>
#include <vector>

#include "base/strings/strcat.h"
#include "base/strings/string_util.h"
#include "base/strings/utf_string_conversions.h"
#include "chrome/browser/ui/views/squishy_shell/import_data.h"
#include "net/cookies/canonical_cookie.h"
#include "net/cookies/cookie_constants.h"
#include "url/url_constants.h"

namespace squishy_shell::import_apply {

// History rows and site icons.
inline bool WebUrl(const GURL& url) {
  return url.is_valid() && url.SchemeIsHTTPOrHTTPS();
}

// Bookmarks keep what the user saved: local files, bookmarklets and sites
// with credentials in the URL, but no browser-internal pages.
inline bool BookmarkUrl(const GURL& url) {
  return url.is_valid() && (url.SchemeIsHTTPOrHTTPS() || url.SchemeIsFile() ||
                            url.SchemeIs(url::kJavaScriptScheme));
}

// A bookmark may legitimately appear under several paths. Match URLs only
// within their destination folder and match same-named sibling folders in
// document order. New children append without rearranging the user's edits.
template <class Model, class Node>
void MergeBookmarks(Model& model,
                    const Node* parent,
                    const std::vector<ImportBookmark>& bookmarks,
                    std::optional<bool> other,
                    ImportOutcome& result) {
  std::set<GURL> urls;
  std::map<std::u16string, std::vector<size_t>> folders;
  for (size_t n = parent->children().size(); n > 0; --n) {
    const auto& child = parent->children()[n - 1];
    if (child->is_folder()) {
      folders[child->GetTitle()].push_back(n - 1);
    } else {
      urls.insert(child->url());
    }
  }
  for (const auto& entry : bookmarks) {
    if (other && *other != entry.other) {
      continue;
    }
    std::u16string title = base::UTF8ToUTF16(entry.title);
    if (!entry.url.is_empty()) {
      if (!BookmarkUrl(entry.url) || !urls.insert(entry.url).second) {
        ++result.skipped["bookmarks"];
      } else if (model.AddURL(parent, parent->children().size(), title,
                              entry.url)) {
        ++result.imported["bookmarks"];
      } else {
        result.errors["bookmarks"] = "Some bookmarks could not be saved.";
      }
      continue;
    }
    // Match the normalization performed by BookmarkNode::SetTitle.
    base::ReplaceChars(title, u"\n\r\t\u2028\u2029", u" ", &title);
    auto& matches = folders[title];
    const auto* dest = matches.empty()
                           ? model.AddFolder(parent, parent->children().size(), title)
                           : parent->children()[matches.back()].get();
    if (!matches.empty()) {
      matches.pop_back();
    }
    if (!dest) {
      result.errors["bookmarks"] = "Some bookmark folders could not be saved.";
      continue;
    }
    MergeBookmarks(model, dest, entry.children, std::nullopt, result);
  }
}

// Chromium and Firefox store a domain cookie's host with a leading dot and a
// host-only cookie's without one. Returns null for expired or invalid cookies.
inline std::unique_ptr<net::CanonicalCookie> ToCanonicalCookie(
    const ImportCookie& cookie,
    base::Time now) {
  if (!cookie.expiry_time.is_null() && cookie.expiry_time <= now) {
    return nullptr;
  }
  const bool domain_cookie = cookie.host_key.starts_with('.');
  const std::string host =
      domain_cookie ? cookie.host_key.substr(1) : cookie.host_key;
  if (host.empty()) {
    return nullptr;
  }
  net::CookieSameSite same_site = net::CookieSameSite::UNSPECIFIED;
  switch (cookie.same_site) {
    case 0:
      same_site = net::CookieSameSite::NO_RESTRICTION;
      break;
    case 1:
      same_site = net::CookieSameSite::LAX_MODE;
      break;
    case 2:
      same_site = net::CookieSameSite::STRICT_MODE;
      break;
  }
  const GURL url(
      base::StrCat({cookie.secure ? "https://" : "http://", host, "/"}));
  auto canonical = net::CanonicalCookie::CreateSanitizedCookie(
      url, cookie.name, cookie.value, domain_cookie ? cookie.host_key : "",
      cookie.path, cookie.creation_time.is_null() ? now : cookie.creation_time,
      cookie.expiry_time, cookie.last_access_time, cookie.secure,
      cookie.http_only, same_site, net::COOKIE_PRIORITY_DEFAULT,
      /*partition_key=*/std::nullopt, /*status=*/nullptr);
  // Expiry is capped at 400 days after creation, which may already be past.
  if (!canonical || canonical->IsExpired(now)) {
    return nullptr;
  }
  return canonical;
}

// Both source rows and existing Chromium rows are cumulative snapshots.
// Taking the maximum keeps retries idempotent and preserves local rankings.
inline void MergeCounts(ImportVisit& visit, int visits, int typed) {
  visit.visit_count = std::max({1, visit.visit_count, visits});
  visit.typed_count =
      std::clamp(std::max(visit.typed_count, typed), 0, visit.visit_count);
}

inline std::vector<ImportVisit> UniqueVisits(std::vector<ImportVisit> input,
                                             base::Time now,
                                             int& skipped) {
  std::map<GURL, size_t> seen;
  std::vector<ImportVisit> visits;
  for (auto& visit : input) {
    if (!WebUrl(visit.url) || visit.last_visit.is_null() ||
        visit.last_visit > now) {
      ++skipped;
      continue;
    }
    const auto [pos, inserted] = seen.emplace(visit.url, visits.size());
    if (inserted) {
      MergeCounts(visit, 0, 0);
      visits.push_back(std::move(visit));
      continue;
    }
    ++skipped;
    auto& current = visits[pos->second];
    MergeCounts(current, visit.visit_count, visit.typed_count);
    if (visit.last_visit > current.last_visit) {
      current.last_visit = visit.last_visit;
      if (!visit.title.empty()) {
        current.title = std::move(visit.title);
      }
    }
  }
  return visits;
}

}  // namespace squishy_shell::import_apply

#endif  // CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_IMPORT_APPLY_HELPERS_H_
