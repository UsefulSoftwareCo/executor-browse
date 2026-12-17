// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/squishy_shell/import_apply_helpers.h"

#include <memory>
#include <string>
#include <utility>
#include <vector>

#include "testing/gtest/include/gtest/gtest.h"

namespace squishy_shell::import_apply {
namespace {

struct Node {
  bool is_folder() const { return link.is_empty(); }
  const GURL& url() const { return link; }
  const std::u16string& GetTitle() const { return title; }
  const auto& children() const { return entries; }

  std::u16string title;
  GURL link;
  mutable std::vector<std::unique_ptr<Node>> entries;
};

struct Model {
  Node* AddURL(const Node* parent,
               size_t index,
               const std::u16string& title,
               const GURL& url) {
    EXPECT_EQ(index, parent->entries.size());
    auto node = std::make_unique<Node>();
    node->title = title;
    node->link = url;
    return parent->entries.emplace_back(std::move(node)).get();
  }

  Node* AddFolder(const Node* parent,
                  size_t index,
                  const std::u16string& title) {
    return AddURL(parent, index, title, GURL());
  }
};

TEST(ImportApplyTest, PreservesOrderAndHierarchyAcrossRepeatedImports) {
  Model model;
  Node bar;
  Node other;
  const GURL one("https://one.test/");
  const GURL two("https://two.test/");
  const GURL three("https://three.test/");
  model.AddURL(&bar, 0, u"Local", one);
  std::vector<ImportBookmark> entries = {
      {.title = "One", .url = one},
      {.title = "Dev\nWork",
       .children = {{.title = "Two", .url = two},
                    {.title = "Deep", .children = {{.title = "One", .url = one}}}}},
      {.title = "Dev Work", .children = {{.title = "Three", .url = three}}},
      {.title = "Other", .url = two, .other = true},
      {.title = "Internal", .url = GURL("chrome://settings/")},
      {.title = "File", .url = GURL("file:///home/me/notes.html")},
      {.title = "Bookmarklet", .url = GURL("javascript:alert(document.title)")},
      {.title = "Router", .url = GURL("http://admin:pw@192.168.1.1/")},
  };
  auto apply = [&]() {
    ImportOutcome result;
    MergeBookmarks(model, &bar, entries, false, result);
    MergeBookmarks(model, &other, entries, true, result);
    return result;
  };
  auto initial = apply();
  EXPECT_EQ(initial.imported["bookmarks"], 7);
  EXPECT_EQ(initial.skipped["bookmarks"], 2);
  auto repeated = apply();
  EXPECT_EQ(repeated.imported["bookmarks"], 0);
  EXPECT_EQ(repeated.skipped["bookmarks"], 9);
  ASSERT_EQ(bar.entries.size(), 6u);
  EXPECT_EQ(bar.entries[0]->title, u"Local");
  const auto& folder = bar.entries[1];
  EXPECT_EQ(folder->title, u"Dev Work");
  ASSERT_EQ(folder->entries.size(), 2u);
  EXPECT_EQ(folder->entries[0]->url(), two);
  ASSERT_EQ(folder->entries[1]->entries.size(), 1u);
  EXPECT_EQ(folder->entries[1]->entries[0]->url(), one);
  ASSERT_EQ(bar.entries[2]->entries.size(), 1u);
  EXPECT_EQ(bar.entries[2]->entries[0]->url(), three);
  EXPECT_TRUE(bar.entries[3]->url().SchemeIsFile());
  EXPECT_EQ(bar.entries[4]->url().spec(), "javascript:alert(document.title)");
  EXPECT_EQ(bar.entries[5]->url().spec(), "http://admin:pw@192.168.1.1/");
  ASSERT_EQ(other.entries.size(), 1u);
  EXPECT_EQ(other.entries[0]->url(), two);
  entries[1].children.push_back({.title = "Three", .url = three});
  EXPECT_EQ(apply().imported["bookmarks"], 1);
  ASSERT_EQ(folder->entries.size(), 3u);
  EXPECT_EQ(folder->entries.back()->url(), three);
}

TEST(ImportApplyTest, VisitCountsDoNotCompoundAcrossImports) {
  const auto now = base::Time::Now();
  const GURL site("https://site.test/");
  int skipped = 0;
  auto visits = UniqueVisits(
      {{site, "Older title", now - base::Days(1), 10, 3},
       {site, "Newer title", now, 4, 4},
       {GURL("https://two.test/"), "Two", now, -1, 20},
       {GURL("file:///tmp/ignored"), "", now},
       {GURL("https://name@example.test/"), "", now},
       {GURL("https://future.test/"), "", now + base::Days(1)},
       {GURL("https://zero.test/"), "", base::Time()}},
      now, skipped);
  ASSERT_EQ(visits.size(), 3u);
  EXPECT_EQ(skipped, 4);
  EXPECT_EQ(visits[0].title, "Newer title");
  EXPECT_EQ(visits[0].last_visit, now);
  EXPECT_EQ(visits[0].visit_count, 10);
  EXPECT_EQ(visits[0].typed_count, 4);
  MergeCounts(visits[0], 0, 0);
  MergeCounts(visits[0], 12, 3);
  MergeCounts(visits[0], 12, 3);
  EXPECT_EQ(visits[0].visit_count, 12);
  EXPECT_EQ(visits[0].typed_count, 4);
  EXPECT_EQ(visits[1].visit_count, 1);
  EXPECT_EQ(visits[1].typed_count, 1);
  EXPECT_EQ(visits[2].url.spec(), "https://name@example.test/");
}

TEST(ImportApplyTest, CookiesKeepDomainScopeSameSiteAndSessionLifetime) {
  const auto now = base::Time::Now();
  ImportCookie domain{.host_key = ".example.com",
                      .name = "sid",
                      .value = "1",
                      .path = "/",
                      .creation_time = now - base::Days(1),
                      .expiry_time = now + base::Days(30),
                      .secure = true,
                      .http_only = true,
                      .same_site = 1};
  auto cookie = ToCanonicalCookie(domain, now);
  ASSERT_TRUE(cookie);
  EXPECT_EQ(cookie->Domain(), ".example.com");
  EXPECT_TRUE(cookie->IsDomainCookie());
  EXPECT_TRUE(cookie->SecureAttribute());
  EXPECT_TRUE(cookie->IsHttpOnly());
  EXPECT_EQ(cookie->SameSite(), net::CookieSameSite::LAX_MODE);
  EXPECT_EQ(cookie->ExpiryDate(), domain.expiry_time);
  EXPECT_EQ(cookie->CreationDate(), domain.creation_time);

  ImportCookie host{.host_key = "app.example.com",
                    .name = "pref",
                    .value = "dark",
                    .path = "/settings",
                    .same_site = 0};
  host.secure = true;
  cookie = ToCanonicalCookie(host, now);
  ASSERT_TRUE(cookie);
  EXPECT_EQ(cookie->Domain(), "app.example.com");
  EXPECT_TRUE(cookie->IsHostCookie());
  EXPECT_EQ(cookie->Path(), "/settings");
  EXPECT_EQ(cookie->SameSite(), net::CookieSameSite::NO_RESTRICTION);
  EXPECT_FALSE(cookie->IsPersistent());
  EXPECT_EQ(cookie->CreationDate(), now);

  ImportCookie local{.host_key = "localhost", .name = "a", .value = "b"};
  cookie = ToCanonicalCookie(local, now);
  ASSERT_TRUE(cookie);
  EXPECT_EQ(cookie->SameSite(), net::CookieSameSite::UNSPECIFIED);
  EXPECT_EQ(cookie->Path(), "/");

  ImportCookie expired = domain;
  expired.expiry_time = now - base::Seconds(1);
  EXPECT_FALSE(ToCanonicalCookie(expired, now));
  ImportCookie capped = domain;
  capped.creation_time = now - base::Days(500);
  capped.expiry_time = now + base::Days(1);
  EXPECT_FALSE(ToCanonicalCookie(capped, now));
  EXPECT_FALSE(ToCanonicalCookie({.host_key = ".", .name = "a"}, now));
  EXPECT_FALSE(ToCanonicalCookie(
      {.host_key = "example.com", .name = "__Host-a", .value = "b"}, now));
}

}  // namespace
}  // namespace squishy_shell::import_apply
