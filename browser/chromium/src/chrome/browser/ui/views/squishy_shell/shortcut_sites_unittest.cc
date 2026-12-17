// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license in the LICENSE file.

#include "chrome/browser/ui/views/squishy_shell/shortcut_sites.h"

#include <limits>
#include <string>
#include <utility>

#include "base/strings/string_number_conversions.h"
#include "base/time/time.h"
#include "testing/gtest/include/gtest/gtest.h"

namespace squishy_shell {
namespace {

history::URLRow Page(std::string url, int visits, int seconds) {
  history::URLRow page{GURL(url)};
  page.set_last_visit(base::Time::UnixEpoch() + base::Seconds(seconds));
  page.set_visit_count(visits);
  return page;
}

TEST(ShortcutSites, ValuesFrequentImportedSitesBeyondRecentPages) {
  history::URLRows pages;
  for (int i = 0; i < 500; ++i) {
    pages.push_back(
        Page("https://site" + base::NumberToString(i) + ".test/", 1, i + 100));
  }
  pages.push_back(Page("https://docs.test/project", 28, 5));
  pages.push_back(Page("https://docs.test/latest", 17, 43));
  pages.push_back(Page("https://other.test/", 40, 50));
  auto sites = RankShortcutSites(std::move(pages), 8);
  ASSERT_EQ(8u, sites.size());
  EXPECT_EQ("https://docs.test/project", sites[0].url().spec());
  EXPECT_EQ(45, sites[0].visit_count());
  EXPECT_EQ(base::Time::UnixEpoch() + base::Seconds(43), sites[0].last_visit());
  EXPECT_EQ("https://other.test/", sites[1].url().spec());
  EXPECT_EQ("https://site499.test/", sites[2].url().spec());
}

TEST(ShortcutSites, SkipsHiddenAndUnvisitedPagesAndNonWebUrls) {
  history::URLRows pages = {
      Page("https://bookmark.test/", 0, 2),
      Page("file:///local", 300, 2),
      Page("http://user@example.test/", 300, 4),
      Page("chrome://newtab/", 500, 2),
      Page("https://hidden.test/", 900, 10),
  };
  pages.back().set_hidden(true);
  EXPECT_TRUE(RankShortcutSites(std::move(pages), 8).empty());
}

TEST(ShortcutSites, KeepsOriginsSeparateAndSaturatesLargeCounts) {
  constexpr int kMax = std::numeric_limits<int>::max();
  auto sites = RankShortcutSites(
      {Page("https://a.test/one", kMax, 5), Page("https://a.test/two", kMax, 6),
       Page("http://a.test/", 25, 8), Page("https://a.test:8443/", 25, 9)},
      8);
  ASSERT_EQ(3u, sites.size());
  EXPECT_EQ("https://a.test/two", sites[0].url().spec());
  EXPECT_EQ(kMax, sites[0].visit_count());
  EXPECT_EQ("https://a.test:8443/", sites[1].url().spec());
  EXPECT_EQ("http://a.test/", sites[2].url().spec());
}

}  // namespace
}  // namespace squishy_shell
