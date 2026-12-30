// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/squishy_shell/import_chromium.h"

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

class ChromiumImportTest : public testing::Test {
 protected:
  void SetUp() override {
    ASSERT_TRUE(dir_.CreateUniqueTempDir());
    source_.path = base::MakeAbsoluteFilePath(dir_.GetPath());
    ASSERT_FALSE(source_.path.empty());
    source_.browser = "chrome";
  }

  void Database(const char* name, const char* query) {
    sql::EnsureSqliteInitialized();
    sqlite3* raw = nullptr;
    int result = sqlite3_open(
        source_.path.AppendASCII(name).AsUTF8Unsafe().c_str(), &raw);
    std::unique_ptr<sqlite3, decltype(&sqlite3_close)> db(raw, sqlite3_close);
    ASSERT_EQ(result, SQLITE_OK);
    ASSERT_EQ(sqlite3_exec(raw, query, nullptr, nullptr, nullptr), SQLITE_OK)
        << sqlite3_errmsg(raw);
  }

  base::ScopedTempDir dir_;
  ImportSource source_;
};

TEST_F(ChromiumImportTest,
       PreservesBothBookmarkFilesFolderOrderAndBookmarklets) {
  source_.kinds = {"bookmarks"};
  ASSERT_TRUE(base::WriteFile(source_.path.AppendASCII("Bookmarks"), R"json({
    "roots": {
      "bookmark_bar":{"children":[
        {"type":"folder","name":"Project","children":[
          {"type":"url","name":"Start","url":"https://start.test/"},
          {"type":"folder","name":"Plan","children":[]}]},
        {"type":"url","name":"End","url":"https://end.test/"},
        {"type":"url","name":"Local","url":"file:///local"},
        {"type":"url","name":"Bookmarklet","url":"javascript:void(0)"},
        {"type":"url","name":"Internal","url":"chrome://settings/"},
        {"type":"url","name":"Login","url":"https://user:pass@login.test/"},
        {"name":"Malformed"}]},
      "other":{"children":[{"type":"url","url":"https://other.test/"}]}}
  })json"));
  ASSERT_TRUE(
      base::WriteFile(source_.path.AppendASCII("AccountBookmarks"), R"json({
    "roots": {
      "bookmark_bar":{"children":[{"type":"url","url":"https://account.test/"}]},
      "synced":{"children":[{"type":"url","url":"https://mobile.test/"}]}}
  })json"));
  const auto counts = CountChromiumImport(source_);
  ASSERT_EQ(counts.size(), 1u);
  EXPECT_EQ(counts.at("bookmarks"), 8);
  ImportData data;
  ReadChromiumImport(source_, data);
  EXPECT_TRUE(data.errors.empty());
  EXPECT_TRUE(data.omitted.empty());
  ASSERT_EQ(data.bookmarks.size(), 8u);
  const auto& folder = data.bookmarks[0];
  EXPECT_FALSE(folder.other);
  ASSERT_EQ(folder.children.size(), 2u);
  EXPECT_EQ(folder.children[0].title, "Start");
  EXPECT_EQ(folder.children[1].title, "Plan");
  EXPECT_EQ(data.bookmarks[1].title, "End");
  EXPECT_EQ(data.bookmarks[2].url, GURL("file:///local"));
  EXPECT_EQ(data.bookmarks[3].url, GURL("javascript:void(0)"));
  EXPECT_EQ(data.bookmarks[4].url, GURL("https://user:pass@login.test/"));
  EXPECT_TRUE(data.bookmarks[5].other);
  EXPECT_EQ(data.bookmarks[6].url, GURL("https://account.test/"));
  EXPECT_TRUE(data.bookmarks[7].other);
  ASSERT_EQ(data.bookmarks[7].children.size(), 1u);
  EXPECT_EQ(data.bookmarks[7].children[0].url, GURL("https://mobile.test/"));
}

TEST_F(ChromiumImportTest, KeepsVisibleVisitStatsAndRelatedPngsOnly) {
  source_.kinds = {"history"};
  Database("History", R"sql(
    CREATE TABLE urls(url, title, last_visit_time, visit_count, typed_count, hidden);
    INSERT INTO urls VALUES
      ('https://first.test/', 'First', 13344473600123456, 34, 11, 0),
      ('https://second.test/', 'Second', 13344473600223456, 2, 8, 0),
      ('https://hidden.test/', 'Hidden', 13344473600323456, 2, 0, 1),
      ('https://offline.test/', 'Saved', 0, 0, 0, 0),
      ('chrome://settings/', 'Settings', 13344473600423456, 2, 1, 0);
  )sql");
  Database("Favicons", R"sql(
    CREATE TABLE icon_mapping(page_url, icon_id);
    CREATE TABLE favicons(id INTEGER PRIMARY KEY, url);
    CREATE TABLE favicon_bitmaps(icon_id, width, height, image_data);
    INSERT INTO icon_mapping VALUES
      ('https://first.test/', 1), ('https://first.test/', 1),
      ('https://second.test/', 2), ('https://hidden.test/', 1);
    INSERT INTO favicons VALUES
      (1,'https://first.test/icon.png'), (2,'https://second.test/icon.png');
    INSERT INTO favicon_bitmaps VALUES
      (1,1,1,X'89504E470D0A1A0A0000000D4948445200000001000000010804000000B51C0C020000000B4944415478DA6364F80F00010501012718E3660000000049454E44AE426082'),
      (2,1,1,zeroblob(68));
  )sql");
  const auto path = source_.path.AppendASCII("History");
  const auto before = base::ReadFileToBytes(path);
  ASSERT_TRUE(before);
  EXPECT_EQ(CountChromiumImport(source_).at("history"), 2);
  ImportData data;
  ReadChromiumImport(source_, data);
  ASSERT_TRUE(data.errors.empty());
  ASSERT_EQ(data.history.size(), 2u);
  EXPECT_EQ(data.history[0].title, "Second");
  EXPECT_EQ(data.history[0].typed_count, 2);
  EXPECT_EQ(data.history[1].visit_count, 34);
  EXPECT_EQ(data.history[1].typed_count, 11);
  EXPECT_EQ(data.history[1].last_visit,
            base::Time::UnixEpoch() + base::Microseconds(1700000000123456));
  ASSERT_EQ(data.icons.size(), 1u);
  EXPECT_EQ(data.icons[0].page_url, GURL("https://first.test/"));
  EXPECT_EQ(data.icons[0].icon_url, GURL("https://first.test/icon.png"));
  EXPECT_EQ(data.icons[0].png.size(), 68u);
  EXPECT_EQ(before, base::ReadFileToBytes(path));
}

TEST_F(ChromiumImportTest, SelectsWebStoreExtensionsAndKeepsPartialAddresses) {
  source_.kinds = {"extensions", "addresses"};
  Database("Web Data", R"sql(
    CREATE TABLE address_type_tokens(guid,type,value);
    INSERT INTO address_type_tokens VALUES
      ('a',7,'Sample'),('a',9,'sample@example.test'),('a',77,'1 Test Lane'),
      ('a',36,'us'),('a',33,'Springfield'),('a',35,'10000'),
      ('b',7,'Name only'),('c',77,'Unknown'),('c',36,'invalid'),
      ('d',33,'City only');
  )sql");
  constexpr char kPreferences[] = R"json({"extensions":{"settings":{
    "abcdefghijklmnopabcdefghijklmnop":{"from_webstore":true,"manifest":{"name":"First"}},
    "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa":{"from_webstore":true,"was_installed_by_default":true},
    "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb":{"from_webstore":false},
    "invalid":{"from_webstore":true}
  }}})json";
  for (const auto* file : {"Secure Preferences", "Preferences"}) {
    ASSERT_TRUE(base::WriteFile(source_.path.AppendASCII(file), kPreferences));
  }
  auto counts = CountChromiumImport(source_);
  EXPECT_EQ(counts.at("extensions"), 1);
  EXPECT_EQ(counts.at("addresses"), 3);
  ImportData data;
  ReadChromiumImport(source_, data);
  EXPECT_TRUE(data.errors.empty());
  ASSERT_EQ(data.addresses.size(), 3u);
  EXPECT_EQ(data.addresses[0].name, "Sample");
  EXPECT_EQ(data.addresses[0].street, "1 Test Lane");
  EXPECT_EQ(data.addresses[0].country, "US");
  EXPECT_EQ(data.addresses[0].city, "Springfield");
  EXPECT_EQ(data.addresses[0].email, "sample@example.test");
  // A name alone is still worth filling in.
  EXPECT_EQ(data.addresses[1].name, "Name only");
  EXPECT_TRUE(data.addresses[1].street.empty());
  // An invalid country is dropped, not the address.
  EXPECT_EQ(data.addresses[2].street, "Unknown");
  EXPECT_TRUE(data.addresses[2].country.empty());
  ASSERT_EQ(data.extensions.size(), 1u);
  EXPECT_EQ(data.extensions[0].name, "First");
  EXPECT_EQ(data.extensions[0].id, "abcdefghijklmnopabcdefghijklmnop");
}

TEST_F(ChromiumImportTest, ExcludesThemesAppsAndBlocklistedStoreItems) {
  source_.kinds = {"extensions"};
  ASSERT_TRUE(
      base::WriteFile(source_.path.AppendASCII("Secure Preferences"), R"json({
    "extensions":{"settings":{
      "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa":{"from_webstore":true,"manifest":{"theme":{}}},
      "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb":{"from_webstore":true,"manifest":{"app":{}}},
      "cccccccccccccccccccccccccccccccc":{"from_webstore":true,"blacklist_state":1},
      "dddddddddddddddddddddddddddddddd":{"from_webstore":true,"omaha_blocklist_state":1},
      "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee":{"from_webstore":true},
      "ffffffffffffffffffffffffffffffff":{"from_webstore":true,"blacklist_state":0}
    }}
  })json"));
  ASSERT_TRUE(base::WriteFile(source_.path.AppendASCII("Preferences"), R"json({
    "extensions":{"settings":{
      "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee":{"extension_telemetry_service_blocklist_state":1}
    }}
  })json"));
  ImportData data;
  ReadChromiumImport(source_, data);
  ASSERT_EQ(data.extensions.size(), 1u);
  EXPECT_EQ(data.extensions[0].id, "ffffffffffffffffffffffffffffffff");
  EXPECT_EQ(data.left_out.size(), 5u);
  EXPECT_EQ(CountChromiumImport(source_).at("extensions"), 6);
}

TEST_F(ChromiumImportTest, SourceSiteRestrictionsKeepGrantsForReview) {
  source_.kinds = {"extensions"};
  ASSERT_TRUE(
      base::WriteFile(source_.path.AppendASCII("Secure Preferences"), R"json({
    "extensions":{"settings":{
      "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa":{"from_webstore":true,
        "disable_reasons":[],"location":1,"withholding_permissions":false,
        "active_permissions":{"explicit_host":["<all_urls>"]},
        "granted_permissions":{"explicit_host":["<all_urls>"]}}
    }}
  })json"));
  const auto path = source_.path.AppendASCII("Preferences");
  ASSERT_TRUE(base::WriteFile(
      path, R"({"extensions":{"user_permissions":{"restricted_sites":[]}}})"));
  ImportData unrestricted;
  ReadChromiumImport(source_, unrestricted);
  ASSERT_EQ(unrestricted.extensions.size(), 1u);
  EXPECT_FALSE(unrestricted.extensions.front().access.empty());
  ASSERT_TRUE(base::WriteFile(path, R"json({
    "extensions":{"user_permissions":{"restricted_sites":["https://private.test"]}}
  })json"));
  ImportData restricted;
  ReadChromiumImport(source_, restricted);
  ASSERT_EQ(restricted.extensions.size(), 1u);
  EXPECT_EQ(restricted.extensions.front().access,
            unrestricted.extensions.front().access);
  EXPECT_FALSE(restricted.extensions.front().disabled);
}

TEST_F(ChromiumImportTest, OnlyActiveGrantedAccessCanShareReview) {
  source_.kinds = {"extensions"};
  ASSERT_TRUE(
      base::WriteFile(source_.path.AppendASCII("Secure Preferences"), R"json({
    "extensions":{"settings":{
      "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa":{"from_webstore":true,
        "disable_reasons":[],"location":1,"withholding_permissions":false,
        "active_permissions":{"api":["storage","tabs"],"manifest_permissions":[],
          "explicit_host":["https://site.test/*"],"scriptable_host":[]},
        "granted_permissions":{"api":["storage","history"],"manifest_permissions":[],
          "explicit_host":["https://site.test/*"],"scriptable_host":[]}},
      "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb":{"from_webstore":true,
        "disable_reasons":[1],"location":1,"withholding_permissions":false,
        "active_permissions":{},"granted_permissions":{}},
      "cccccccccccccccccccccccccccccccc":{"from_webstore":true,
        "disable_reasons":[],"location":1,"withholding_permissions":true,
        "active_permissions":{},"granted_permissions":{}},
      "dddddddddddddddddddddddddddddddd":{"from_webstore":true}
    }}
  })json"));
  ImportData data;
  ReadChromiumImport(source_, data);
  ASSERT_EQ(data.extensions.size(), 4u);
  EXPECT_TRUE(data.extensions[1].disabled);
  EXPECT_TRUE(data.extensions[1].access.empty());
  EXPECT_TRUE(data.extensions[3].access.empty());
  const auto& access = data.extensions[0].access;
  auto requested = base::DictValue()
                       .Set("api", base::ListValue().Append("storage"))
                       .Set("manifest_permissions", base::ListValue())
                       .Set("scriptable_host", base::ListValue())
                       .Set("explicit_host",
                            base::ListValue().Append("https://site.test/*"));
  EXPECT_TRUE(HasImportGrants(access, requested));
  for (const auto* permission : {"tabs", "history", "cookies"}) {
    auto expanded = requested.Clone();
    expanded.FindList("api")->Append(permission);
    EXPECT_FALSE(HasImportGrants(access, expanded));
  }
  for (const auto* field :
       {"scriptable_host", "explicit_host", "manifest_permissions"}) {
    auto expanded = requested.Clone();
    expanded.FindList(field)->Append("<all_urls>");
    EXPECT_FALSE(HasImportGrants(access, expanded));
  }
  EXPECT_FALSE(HasImportGrants(base::DictValue(), requested));
  EXPECT_FALSE(HasImportGrants(access, base::DictValue()));
  // Withheld permissions keep the (empty) grants, which match nothing.
  EXPECT_FALSE(data.extensions[2].access.empty());
  EXPECT_FALSE(HasImportGrants(data.extensions[2].access, requested));
}

TEST_F(ChromiumImportTest, DistinguishesFailedFromEmptyCategories) {
  source_.kinds = {"bookmarks", "history", "extensions"};
  ASSERT_TRUE(base::WriteFile(source_.path.AppendASCII("Bookmarks"), "{"));
  ASSERT_TRUE(base::WriteFile(source_.path.AppendASCII("Preferences"), "{}"));
  const auto counts = CountChromiumImport(source_);
  ASSERT_EQ(counts.size(), 1u);
  EXPECT_EQ(counts.at("extensions"), 0);
  ImportData data;
  ReadChromiumImport(source_, data);
  EXPECT_EQ(data.errors.size(), 2u);
  EXPECT_TRUE(data.errors.contains("bookmarks"));
  EXPECT_TRUE(data.errors.contains("history"));
  EXPECT_FALSE(base::PathExists(source_.path.AppendASCII("History")));
}

TEST_F(ChromiumImportTest, NormalReaderOnlySeesCommittedRowsDuringAnUpdate) {
  sql::EnsureSqliteInitialized();
  const auto path = source_.path.AppendASCII("History");
  const auto journal = source_.path.AppendASCII("History-journal");
  sqlite3* raw = nullptr;
  const int result = sqlite3_open(path.AsUTF8Unsafe().c_str(), &raw);
  std::unique_ptr<sqlite3, decltype(&sqlite3_close)> writer(raw, sqlite3_close);
  ASSERT_EQ(result, SQLITE_OK);
  ASSERT_EQ(sqlite3_exec(raw, R"sql(
    PRAGMA locking_mode=NORMAL;
    PRAGMA journal_mode=TRUNCATE;
    CREATE TABLE items(title);
    INSERT INTO items VALUES('Committed');
    BEGIN;
    UPDATE items SET title='Pending';
  )sql",
                         nullptr, nullptr, nullptr),
            SQLITE_OK);
  ASSERT_GT(base::GetFileSize(journal), 0);
  const auto before = base::ReadFileToBytes(journal);
  ASSERT_TRUE(before);
  auto expect_committed = [&] {
    std::string title;
    ASSERT_TRUE(
        ReadImportRows(path, "SELECT title FROM items", [&](sqlite3_stmt* row) {
          title = SqlText(row, 0);
          return true;
        }));
    EXPECT_EQ(title, "Committed");
  };
  expect_committed();
  EXPECT_EQ(base::ReadFileToBytes(journal), before);
  ASSERT_EQ(sqlite3_exec(raw, "ROLLBACK", nullptr, nullptr, nullptr),
            SQLITE_OK);
  EXPECT_EQ(base::GetFileSize(journal), 0);
  expect_committed();
}

// Chromium keeps most databases in exclusive locking mode, so a running
// browser never lets another connection read them in place.
TEST_F(ChromiumImportTest, ReadsCommittedRowsFromALockedLiveDatabase) {
  sql::EnsureSqliteInitialized();
  const auto path = source_.path.AppendASCII("History");
  const auto journal = source_.path.AppendASCII("History-journal");
  sqlite3* raw = nullptr;
  const int result = sqlite3_open(path.AsUTF8Unsafe().c_str(), &raw);
  std::unique_ptr<sqlite3, decltype(&sqlite3_close)> writer(raw, sqlite3_close);
  ASSERT_EQ(result, SQLITE_OK);
  ASSERT_EQ(sqlite3_exec(raw, R"sql(
    PRAGMA locking_mode=EXCLUSIVE;
    PRAGMA journal_mode=TRUNCATE;
    CREATE TABLE items(title);
    INSERT INTO items VALUES('Committed');
  )sql",
                         nullptr, nullptr, nullptr),
            SQLITE_OK);
  ASSERT_EQ(base::GetFileSize(journal), 0);
  const auto before = base::ReadFileToBytes(path);
  ASSERT_TRUE(before);
  std::string title;
  auto read = [&] {
    title.clear();
    return ReadImportRows(path, "SELECT title FROM items",
                          [&](sqlite3_stmt* row) {
                            title = SqlText(row, 0);
                            return true;
                          });
  };
  EXPECT_TRUE(read());
  EXPECT_EQ(title, "Committed");
  EXPECT_EQ(before, base::ReadFileToBytes(path));
  EXPECT_EQ(base::GetFileSize(journal), 0);

  ASSERT_EQ(sqlite3_exec(raw, "BEGIN; UPDATE items SET title='Pending'",
                         nullptr, nullptr, nullptr),
            SQLITE_OK);
  ASSERT_GT(base::GetFileSize(journal), 0);
  const auto pending_journal = base::ReadFileToBytes(journal);
  // The copied hot journal is rolled back in the private snapshot.
  EXPECT_TRUE(read());
  EXPECT_EQ(title, "Committed");
  EXPECT_EQ(base::ReadFileToBytes(journal), pending_journal);
  ASSERT_EQ(sqlite3_exec(raw, "COMMIT", nullptr, nullptr, nullptr), SQLITE_OK);
  EXPECT_TRUE(read());
  EXPECT_EQ(title, "Pending");
}

TEST_F(ChromiumImportTest, ReadsHistoryWhileTheSourceHoldsAnExclusiveLock) {
  source_.kinds = {"history"};
  sql::EnsureSqliteInitialized();
  const auto path = source_.path.AppendASCII("History");
  sqlite3* raw = nullptr;
  const int result = sqlite3_open(path.AsUTF8Unsafe().c_str(), &raw);
  std::unique_ptr<sqlite3, decltype(&sqlite3_close)> writer(raw, sqlite3_close);
  ASSERT_EQ(result, SQLITE_OK);
  ASSERT_EQ(sqlite3_exec(raw, R"sql(
    PRAGMA locking_mode=EXCLUSIVE;
    PRAGMA journal_mode=WAL;
    CREATE TABLE urls(url, title, last_visit_time, visit_count, typed_count,
                      hidden);
    INSERT INTO urls VALUES
      ('https://live.test/', 'Live', 13344473600123456, 3, 1, 0);
    BEGIN EXCLUSIVE;
    INSERT INTO urls VALUES
      ('https://pending.test/', 'Pending', 13344473600223456, 1, 0, 0);
  )sql",
                         nullptr, nullptr, nullptr),
            SQLITE_OK);
  EXPECT_EQ(CountChromiumImport(source_).at("history"), 1);
  ImportData data;
  ReadChromiumImport(source_, data);
  EXPECT_TRUE(data.errors.empty());
  ASSERT_EQ(data.history.size(), 1u);
  EXPECT_EQ(data.history[0].title, "Live");
  ASSERT_EQ(sqlite3_exec(raw, "COMMIT", nullptr, nullptr, nullptr), SQLITE_OK);
}

TEST_F(ChromiumImportTest, ClosedWalDatabaseDoesNotGainSidecars) {
  Database("Web Data", R"sql(
    PRAGMA journal_mode=WAL;
    CREATE TABLE items(title);
    INSERT INTO items VALUES('One');
  )sql");
  auto path = source_.path.AppendASCII("Web Data");
  std::string title;
  EXPECT_TRUE(
      ReadImportRows(path, "SELECT title FROM items", [&](sqlite3_stmt* row) {
        title = SqlText(row, 0);
        return true;
      }));
  EXPECT_EQ(title, "One");
  EXPECT_FALSE(ReadImportRows(path, "DELETE FROM items",
                              [](sqlite3_stmt*) { return true; }));
  EXPECT_FALSE(base::PathExists(source_.path.AppendASCII("Web Data-wal")));
  EXPECT_FALSE(base::PathExists(source_.path.AppendASCII("Web Data-shm")));
}

TEST_F(ChromiumImportTest, ReadsCommittedWalChangesAndIgnoresInvalidWal) {
  sql::EnsureSqliteInitialized();
  const auto path = source_.path.AppendASCII("History");
  sqlite3* raw = nullptr;
  int result = sqlite3_open(path.AsUTF8Unsafe().c_str(), &raw);
  std::unique_ptr<sqlite3, decltype(&sqlite3_close)> writer(raw, sqlite3_close);
  ASSERT_EQ(result, SQLITE_OK);
  ASSERT_EQ(sqlite3_exec(raw, R"sql(
    PRAGMA locking_mode=NORMAL;
    PRAGMA journal_mode=WAL;
    CREATE TABLE recent(title);
    INSERT INTO recent VALUES('Committed');
  )sql",
                         nullptr, nullptr, nullptr),
            SQLITE_OK);
  ASSERT_TRUE(base::PathExists(source_.path.AppendASCII("History-wal")));
  std::string title;
  auto read = [&] {
    return ReadImportRows(path, "SELECT title FROM recent",
                          [&](sqlite3_stmt* row) {
                            title = SqlText(row, 0);
                            return true;
                          });
  };
  EXPECT_TRUE(read());
  EXPECT_EQ(title, "Committed");
  writer.reset();
  // SQLite verifies WAL frame checksums and ignores a WAL that isn't valid,
  // exactly as it would when the source browser next opens the database.
  ASSERT_TRUE(
      base::WriteFile(source_.path.AppendASCII("History-wal"), "truncated"));
  title.clear();
  EXPECT_TRUE(read());
  EXPECT_EQ(title, "Committed");
  EXPECT_EQ(base::GetFileSize(source_.path.AppendASCII("History-wal")), 9);
}

#if BUILDFLAG(IS_POSIX)
TEST_F(ChromiumImportTest, RejectsLinksAndSpecialSidecars) {
  source_.kinds = {"bookmarks", "history"};
  const auto target = source_.path.AppendASCII("external");
  ASSERT_TRUE(
      base::WriteFile(target, R"({"roots":{"other":{"children":[]}}})"));
  ASSERT_TRUE(
      base::CreateSymbolicLink(target, source_.path.AppendASCII("Bookmarks")));
  Database("History",
           "CREATE TABLE "
           "urls(url,title,last_visit_time,visit_count,typed_count,hidden)");
  ASSERT_TRUE(base::CreateSymbolicLink(
      target, source_.path.AppendASCII("History-wal")));
  ImportData data;
  ReadChromiumImport(source_, data);
  EXPECT_TRUE(data.errors.contains("bookmarks"));
  EXPECT_TRUE(data.errors.contains("history"));
}
#endif

TEST_F(ChromiumImportTest, TruncatesLargeCategoriesInsteadOfFailing) {
  source_.kinds = {"bookmarks", "history", "extensions", "addresses"};
  std::string bookmarks = R"({"roots":{"bookmark_bar":{"children":[)";
  for (size_t i = 0; i < kImportMaxBookmarks + 3; ++i) {
    base::StrAppend(&bookmarks,
                    {i ? "," : "", R"({"type":"url","url":"https://b.test/)",
                     base::NumberToString(i), R"("})"});
  }
  bookmarks += R"(]},"other":{"children":[{"type":"folder","children":[
    {"type":"url","url":"https://late.test/1"},
    {"type":"url","url":"https://late.test/2"}]}]}}})";
  ASSERT_TRUE(
      base::WriteFile(source_.path.AppendASCII("Bookmarks"), bookmarks));
  Database("History", base::StrCat({R"sql(
    CREATE TABLE urls(url, title, last_visit_time, visit_count, typed_count,
                      hidden);
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<)sql",
                                    base::NumberToString(kImportMaxHistory + 7),
                                    R"sql()
    INSERT INTO urls SELECT 'https://h.test/'||i, 'Page', 13344473600000000+i,
      1, 0, 0 FROM n;
  )sql"})
                          .c_str());
  std::string web_data = "CREATE TABLE address_type_tokens(guid,type,value);";
  for (int i = 0; i < 1002; ++i) {
    base::StrAppend(&web_data,
                    {"INSERT INTO address_type_tokens VALUES('g",
                     base::NumberToString(10000 + i), "',7,'Name');"});
  }
  Database("Web Data", web_data.c_str());
  std::string settings;
  for (int i = 0; i < 1001; ++i) {
    // 32 characters in a-p: 28 'a's then the index in base 16 as a-p.
    std::string id(28, 'a');
    for (int shift = 12; shift >= 0; shift -= 4) {
      id += static_cast<char>('a' + ((i >> shift) & 15));
    }
    base::StrAppend(&settings,
                    {i ? "," : "", "\"", id, R"(":{"from_webstore":true})"});
  }
  ASSERT_TRUE(base::WriteFile(
      source_.path.AppendASCII("Preferences"),
      base::StrCat({R"({"extensions":{"settings":{)", settings, "}}}"})));

  ImportData data;
  ReadChromiumImport(source_, data);
  EXPECT_TRUE(data.errors.empty());
  EXPECT_EQ(CollectBookmarks(data.bookmarks, nullptr), kImportMaxBookmarks);
  EXPECT_EQ(data.omitted["bookmarks"], 5);
  EXPECT_EQ(data.history.size(), kImportMaxHistory);
  EXPECT_EQ(data.omitted["history"], 7);
  EXPECT_EQ(data.history.front().url,
            GURL(base::StrCat({"https://h.test/",
                               base::NumberToString(kImportMaxHistory + 7)})));
  EXPECT_EQ(data.extensions.size(), 1000u);
  EXPECT_EQ(data.omitted["extensions"], 1);
  EXPECT_EQ(data.addresses.size(), 1000u);
  EXPECT_EQ(data.omitted["addresses"], 2);
  const auto counts = CountChromiumImport(source_);
  EXPECT_EQ(counts.at("history"), static_cast<int>(kImportMaxHistory));
  EXPECT_EQ(counts.at("extensions"), 1000);
}

TEST_F(ChromiumImportTest, CountsAndReadsCookiesWhenSelected) {
  source_.kinds = {"cookies"};
  ASSERT_TRUE(base::CreateDirectory(source_.path.AppendASCII("Network")));
  Database("Network/Cookies", R"sql(
    CREATE TABLE meta(key, value);
    INSERT INTO meta VALUES('version', '24');
    CREATE TABLE cookies(creation_utc, host_key, top_frame_site_key, name,
      value, encrypted_value, path, expires_utc, is_secure, is_httponly,
      last_access_utc, has_expires, samesite);
    INSERT INTO cookies VALUES
      (13344473600000000, '.site.test', '', 'a', 'one', X'', '/', 0, 1, 1,
       13344473600000000, 0, 1);
  )sql");
  EXPECT_EQ(CountChromiumImport(source_).at("cookies"), 1);
  ImportData data;
  ReadChromiumImport(source_, data);
  EXPECT_TRUE(data.errors.empty());
  ASSERT_EQ(data.cookies.size(), 1u);
  EXPECT_EQ(data.cookies[0].value, "one");

  source_.kinds = {"history"};
  ImportData without;
  ReadChromiumImport(source_, without);
  EXPECT_TRUE(without.cookies.empty());
}

}  // namespace
}  // namespace squishy_shell
