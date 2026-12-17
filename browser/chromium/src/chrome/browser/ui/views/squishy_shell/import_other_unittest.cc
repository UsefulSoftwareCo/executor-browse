// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/squishy_shell/import_other.h"

#include <memory>

#include "base/files/file_util.h"
#include "base/files/scoped_temp_dir.h"
#include "base/strings/strcat.h"
#include "base/strings/string_number_conversions.h"
#include "build/build_config.h"
#include "chrome/browser/ui/views/squishy_shell/import_sql.h"
#include "sql/initialization.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "third_party/sqlite/sqlite3.h"

namespace squishy_shell {
namespace {

class OtherImportTest : public testing::Test {
 protected:
  void SetUp() override {
    ASSERT_TRUE(dir_.CreateUniqueTempDir());
    source_.path = base::MakeAbsoluteFilePath(dir_.GetPath());
    ASSERT_FALSE(source_.path.empty());
    source_.browser = "firefox";
    source_.kinds = {"bookmarks", "history"};
  }

  void CreateDatabase(const char* name, const std::string& query) {
    sql::EnsureSqliteInitialized();
    sqlite3* raw = nullptr;
    int result = sqlite3_open(
        source_.path.AppendASCII(name).AsUTF8Unsafe().c_str(), &raw);
    std::unique_ptr<sqlite3, decltype(&sqlite3_close)> db(raw, sqlite3_close);
    ASSERT_EQ(result, SQLITE_OK);
    ASSERT_EQ(sqlite3_exec(raw, query.c_str(), nullptr, nullptr, nullptr),
              SQLITE_OK)
        << sqlite3_errmsg(raw);
  }

  void CreatePlaces() {
    CreateDatabase("places.sqlite", R"sql(
      CREATE TABLE moz_places(id INTEGER PRIMARY KEY, url, title, visit_count,
                              hidden, typed, last_visit_date);
      INSERT INTO moz_places VALUES
        (1, 'https://first.test/', 'First', 17, 0, 1, 1700000000123456),
        (2, 'https://second.test/', 'Second', 1, 0, 0, 1700000001000000),
        (3, 'file:///tmp/skip', 'Local', 5, 0, 1, 1700000002000000),
        (4, 'https://hidden.test/', 'Hidden', 20, 1, 1, 1700000003000000),
        (5, 'https://saved.test/', 'Saved', 0, 0, 0, NULL),
        (6, 'https://future.test/', 'Future', 2, 0, 0, 9100000000000000);
      CREATE TABLE moz_bookmarks(id INTEGER PRIMARY KEY, parent, type, guid,
                                 title, position, fk);
      INSERT INTO moz_bookmarks VALUES
        (10, 0, 2, 'toolbar_____', 'Toolbar', 2, NULL),
        (11, 0, 2, 'menu________', 'Menu', 1, NULL),
        (12, 0, 2, 'tags________', 'Tags', 3, NULL),
        (13, 10, 1, 'second', NULL, 2, 2),
        (14, 10, 2, 'folder', 'Projects', 0, NULL),
        (15, 14, 1, 'first', 'Custom', 0, 1),
        (16, 10, 1, 'bad', 'Local', 1, 3),
        (17, 11, 1, 'other', 'Saved', 0, 5),
        (18, 12, 1, 'tag', 'A tag', 0, 1),
        (21, 12, 2, 'tagfolder', 'tag-name', 1, NULL),
        (22, 21, 1, 'tagged', NULL, 0, 2),
        (19, 10, 2, 'empty', 'Empty', 3, NULL),
        (20, 20, 2, 'orphan', 'Orphan', 0, NULL);
    )sql");
  }

  base::ScopedTempDir dir_;
  ImportSource source_;
};

TEST_F(OtherImportTest, KeepsFirefoxBookmarkOrderAndVisitStatistics) {
  CreatePlaces();
  const auto path = source_.path.AppendASCII("places.sqlite");
  const auto before = base::ReadFileToBytes(path);
  ASSERT_TRUE(before);
  auto counts = CountOtherImport(source_);
  EXPECT_EQ(counts.at("bookmarks"), 4);
  EXPECT_EQ(counts.at("history"), 2);
  ImportData data;
  ReadOtherImport(source_, data);
  EXPECT_TRUE(data.errors.empty());
  EXPECT_TRUE(data.omitted.empty());
  ASSERT_EQ(data.bookmarks.size(), 5u);
  EXPECT_EQ(data.bookmarks[0].title, "Projects");
  EXPECT_FALSE(data.bookmarks[0].other);
  ASSERT_EQ(data.bookmarks[0].children.size(), 1u);
  EXPECT_EQ(data.bookmarks[0].children[0].title, "Custom");
  EXPECT_EQ(data.bookmarks[0].children[0].url, GURL("https://first.test/"));
  // Local files are kept as bookmarks, though not as history.
  EXPECT_EQ(data.bookmarks[1].title, "Local");
  EXPECT_EQ(data.bookmarks[1].url, GURL("file:///tmp/skip"));
  EXPECT_EQ(data.bookmarks[2].title, "Second");
  EXPECT_EQ(data.bookmarks[3].title, "Empty");
  EXPECT_TRUE(data.bookmarks[3].children.empty());
  EXPECT_TRUE(data.bookmarks[4].other);
  EXPECT_EQ(data.bookmarks[4].url, GURL("https://saved.test/"));
  ASSERT_EQ(data.history.size(), 2u);
  EXPECT_EQ(data.history[0].title, "Second");
  EXPECT_EQ(data.history[1].last_visit,
            base::Time::UnixEpoch() + base::Microseconds(1700000000123456));
  EXPECT_EQ(data.history[1].visit_count, 17);
  EXPECT_EQ(data.history[1].typed_count, 1);
  EXPECT_EQ(before, base::ReadFileToBytes(path));
}

TEST_F(OtherImportTest, OnlyImportsIconsForSelectedZenPages) {
  CreatePlaces();
  source_.browser = "zen";
  source_.kinds = {"history"};
  CreateDatabase("favicons.sqlite", R"sql(
    CREATE TABLE moz_icons(id INTEGER PRIMARY KEY, icon_url, data);
    CREATE TABLE moz_icons_to_pages(page_id, icon_id);
    CREATE TABLE moz_pages_w_icons(id INTEGER PRIMARY KEY, page_url);
    INSERT INTO moz_pages_w_icons VALUES
      (1,'https://first.test/'), (2,'https://saved.test/');
    INSERT INTO moz_icons_to_pages VALUES (1,1), (2,1), (1,1);
    INSERT INTO moz_icons VALUES (1, 'https://first.test/icon.png',
      X'89504E470D0A1A0A0000000D4948445200000001000000010804000000B51C0C020000000B4944415478DA6364F80F00010501012718E3660000000049454E44AE426082');
  )sql");
  ImportData data;
  ReadOtherImport(source_, data);
  EXPECT_TRUE(data.errors.empty());
  EXPECT_TRUE(data.bookmarks.empty());
  ASSERT_EQ(data.icons.size(), 1u);
  EXPECT_EQ(data.icons.front().page_url, GURL("https://first.test/"));
  EXPECT_EQ(data.icons.front().icon_url, GURL("https://first.test/icon.png"));
  EXPECT_EQ(data.icons.front().png.size(), 68u);
}

TEST_F(OtherImportTest, KeepsPartialAddressesAndIgnoresDeletedEntries) {
  source_.kinds = {"addresses"};
  ASSERT_TRUE(
      base::WriteFile(source_.path.AppendASCII("autofill-profiles.json"),
                      R"json({"addresses":[
    {"given-name":"Sam","family-name":"Example","address-level2":"London",
     "street-address":"12 Example Street","country":"gb"},
    {"deleted":true,"street-address":"Removed"},
    {"country":"unknown","street-address":"No valid country"},
    {"email":"only@example.test"},
    {"country":"US"},
    {},false]})json"));
  EXPECT_EQ(CountOtherImport(source_).at("addresses"), 3);
  ImportData data;
  ReadOtherImport(source_, data);
  EXPECT_TRUE(data.errors.empty());
  ASSERT_EQ(data.addresses.size(), 3u);
  EXPECT_EQ(data.addresses.front().name, "Sam Example");
  EXPECT_EQ(data.addresses.front().street, "12 Example Street");
  EXPECT_EQ(data.addresses.front().city, "London");
  EXPECT_EQ(data.addresses.front().country, "GB");
  EXPECT_EQ(data.addresses[1].street, "No valid country");
  EXPECT_TRUE(data.addresses[1].country.empty());
  EXPECT_EQ(data.addresses[2].email, "only@example.test");
}

TEST_F(OtherImportTest, ReportsUnreadableCategoriesSeparately) {
  CreatePlaces();
  source_.kinds = {"history", "addresses"};
  ASSERT_TRUE(base::WriteFile(
      source_.path.AppendASCII("autofill-profiles.json"), "invalid"));
  const auto counts = CountOtherImport(source_);
  EXPECT_EQ(counts.at("history"), 2);
  EXPECT_FALSE(counts.contains("addresses"));
  ImportData data;
  ReadOtherImport(source_, data);
  EXPECT_EQ(data.errors.size(), 1u);
  EXPECT_TRUE(data.errors.contains("addresses"));
  EXPECT_EQ(data.history.size(), 2u);
  EXPECT_TRUE(data.bookmarks.empty());
}

TEST_F(OtherImportTest, SafariHistoryUsesLatestTitleAndAppleEpoch) {
  source_.browser = "safari";
  CreateDatabase("History.db", R"sql(
    CREATE TABLE history_items(id INTEGER PRIMARY KEY, url, visit_count);
    CREATE TABLE history_visits(history_item, title, visit_time);
    INSERT INTO history_items VALUES (42, 'https://safari.test/', 2);
    INSERT INTO history_visits VALUES
      (42, 'Latest', 700000000.25), (42, 'First', 600000000.0);
  )sql");
  const auto counts = CountOtherImport(source_);
  EXPECT_EQ(counts.at("history"), 1);
  EXPECT_FALSE(counts.contains("bookmarks"));
  ImportData data;
  ReadOtherImport(source_, data);
  EXPECT_TRUE(data.errors.contains("bookmarks"));
  ASSERT_EQ(data.history.size(), 1u);
  EXPECT_EQ(data.history.front().title, "Latest");
  EXPECT_EQ(data.history.front().visit_count, 2);
  EXPECT_EQ(data.history.front().last_visit,
            base::Time::FromMillisecondsSinceUnixEpoch(1678307200250LL));
}

#if BUILDFLAG(IS_MAC)
TEST_F(OtherImportTest, SafariBookmarksKeepFavoritesAndMenuSeparate) {
  source_.browser = "safari";
  source_.kinds = {"bookmarks"};
  ASSERT_TRUE(base::WriteFile(source_.path.AppendASCII("Bookmarks.plist"),
                              R"xml(<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>Children</key><array>
<dict><key>WebBookmarkType</key><string>WebBookmarkTypeList</string>
<key>Title</key><string>BookmarksBar</string>
<key>Children</key><array><dict>
<key>WebBookmarkType</key><string>WebBookmarkTypeLeaf</string>
<key>URLString</key><string>https://example.test/</string>
<key>URIDictionary</key><dict><key>title</key><string>Example</string></dict>
</dict></array></dict>
<dict><key>WebBookmarkType</key><string>WebBookmarkTypeList</string>
<key>Title</key><string>BookmarksMenu</string>
<key>Children</key><array><dict>
<key>WebBookmarkType</key><string>WebBookmarkTypeList</string>
<key>Title</key><string>Empty folder</string>
</dict></array></dict></array></dict></plist>)xml"));
  EXPECT_EQ(CountOtherImport(source_).at("bookmarks"), 1);
  ImportData data;
  ReadOtherImport(source_, data);
  EXPECT_TRUE(data.errors.empty());
  ASSERT_EQ(data.bookmarks.size(), 2u);
  EXPECT_EQ(data.bookmarks[0].title, "Example");
  EXPECT_FALSE(data.bookmarks[0].other);
  EXPECT_EQ(data.bookmarks[1].title, "Empty folder");
  EXPECT_TRUE(data.bookmarks[1].other);
}
#endif

TEST_F(OtherImportTest, KeepsBookmarkletsAndTruncatesLargeHistory) {
  CreateDatabase("places.sqlite",
                 base::StrCat({R"sql(
    CREATE TABLE moz_places(id INTEGER PRIMARY KEY, url, title, visit_count,
                            hidden, typed, last_visit_date);
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<)sql",
                               base::NumberToString(kImportMaxHistory + 4),
                               R"sql()
    INSERT INTO moz_places SELECT i, 'https://h.test/'||i, 'Page', 1, 0, 0,
      1700000000000000+i FROM n;
    INSERT INTO moz_places VALUES
      (900000000, 'javascript:alert(1)', 'Bookmarklet', 0, 0, 0, NULL);
    CREATE TABLE moz_bookmarks(id INTEGER PRIMARY KEY, parent, type, guid,
                               title, position, fk);
    INSERT INTO moz_bookmarks VALUES
      (10, 0, 2, 'toolbar_____', 'Toolbar', 0, NULL),
      (11, 10, 1, 'js', NULL, 0, 900000000);
  )sql"})
                     .c_str());
  ImportData data;
  ReadOtherImport(source_, data);
  EXPECT_TRUE(data.errors.empty());
  ASSERT_EQ(data.bookmarks.size(), 1u);
  EXPECT_EQ(data.bookmarks[0].url, GURL("javascript:alert(1)"));
  EXPECT_EQ(data.bookmarks[0].title, "Bookmarklet");
  EXPECT_EQ(data.history.size(), kImportMaxHistory);
  EXPECT_EQ(data.omitted["history"], 4);
  EXPECT_EQ(CountOtherImport(source_).at("history"),
            static_cast<int>(kImportMaxHistory));
}

TEST_F(OtherImportTest, CountsAndReadsFirefoxCookies) {
  source_.kinds = {"cookies"};
  CreateDatabase("cookies.sqlite", R"sql(
    CREATE TABLE moz_cookies(id INTEGER PRIMARY KEY, originAttributes, name,
      value, host, path, expiry, lastAccessed, creationTime, isSecure,
      isHttpOnly, sameSite);
    INSERT INTO moz_cookies VALUES
      (1, '', 'a', 'one', '.fox.test', '/', 32503680000, 1, 1, 1, 0, 2),
      (2, '', 'b', 'old', 'fox.test', '/', 1000, 1, 1, 0, 0, 0);
  )sql");
  EXPECT_EQ(CountOtherImport(source_).at("cookies"), 1);
  ImportData data;
  ReadOtherImport(source_, data);
  EXPECT_TRUE(data.errors.empty());
  ASSERT_EQ(data.cookies.size(), 1u);
  EXPECT_EQ(data.cookies[0].value, "one");
  EXPECT_EQ(data.cookies[0].same_site, 2);
}

}  // namespace
}  // namespace squishy_shell
