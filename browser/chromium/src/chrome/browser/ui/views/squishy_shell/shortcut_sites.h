// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_SHORTCUT_SITES_H_
#define CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_SHORTCUT_SITES_H_

#include <stdint.h>

#include <algorithm>
#include <functional>
#include <map>
#include <utility>
#include <vector>

#include "base/numerics/safe_conversions.h"
#include "components/history/core/browser/url_row.h"
#include "url/origin.h"

namespace squishy_shell {

// Keep the most visited page for each origin, but rank by the combined
// visits to all of its pages. Ties favor the most recent visit.
inline history::URLRows RankShortcutSites(history::URLRows pages,
                                          size_t limit) {
  struct Site {
    size_t best;
    int64_t visits;
    base::Time latest;
  };
  auto score = [](const history::URLRow& page) {
    return std::pair(page.visit_count(), page.last_visit());
  };
  std::map<url::Origin, size_t> origins;
  std::vector<Site> sites;
  for (size_t i = 0; i < pages.size(); ++i) {
    const auto& page = pages[i];
    const GURL& url = page.url();
    if (page.visit_count() <= 0 || page.hidden() || !url.is_valid() ||
        !url.SchemeIsHTTPOrHTTPS() || url.has_username() ||
        url.has_password()) {
      continue;
    }
    auto [it, added] =
        origins.try_emplace(url::Origin::Create(url), sites.size());
    if (added) {
      sites.push_back({i, page.visit_count(), page.last_visit()});
      continue;
    }
    Site& site = sites[it->second];
    site.visits += page.visit_count();
    site.latest = std::max(site.latest, page.last_visit());
    if (score(page) > score(pages[site.best])) {
      site.best = i;
    }
  }
  limit = std::min(sites.size(), limit);
  std::ranges::partial_sort(
      sites, sites.begin() + limit, std::greater<>(),
      [](const Site& site) { return std::pair(site.visits, site.latest); });
  history::URLRows result;
  for (size_t i = 0; i < limit; ++i) {
    const auto& site = sites[i];
    auto& page = pages[site.best];
    page.set_visit_count(base::saturated_cast<int>(site.visits));
    page.set_last_visit(site.latest);
    result.push_back(std::move(page));
  }
  return result;
}

}  // namespace squishy_shell

#endif  // CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_SHORTCUT_SITES_H_
