// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/squishy_shell/import_ublock.h"

#include <map>
#include <memory>
#include <string>

#include "base/command_line.h"
#include "base/files/file_util.h"
#include "base/files/scoped_temp_dir.h"
#include "base/test/task_environment.h"
#include "base/test/values_test_util.h"
#include "chrome/browser/ui/views/squishy_shell/import_chromium.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "third_party/leveldatabase/env_chromium.h"
#include "third_party/leveldatabase/src/include/leveldb/db.h"

namespace squishy_shell {
namespace {

using base::test::ParseJsonDict;

constexpr char kHelium[] = "blockjmkbacgjkknlgpkjjiijinjdanf";
constexpr char kStore[] = "cjpalhdlnbpafiamejdnhcphjbkeiagm";

class UBlockImportTest : public testing::Test {
 protected:
  // Opening a database reads the command line and uses the thread pool.
  static void SetUpTestSuite() { base::CommandLine::Init(0, nullptr); }

  void SetUp() override {
    ASSERT_TRUE(dir_.CreateUniqueTempDir());
    source_.path = base::MakeAbsoluteFilePath(dir_.GetPath());
    source_.browser = "helium";
    source_.kinds = {"extensions"};
  }

  base::FilePath Folder(const char* id) {
    return source_.path.AppendASCII("Local Extension Settings").AppendASCII(id);
  }

  std::unique_ptr<leveldb::DB> Write(
      const char* id,
      const std::map<std::string, std::string>& values) {
    EXPECT_TRUE(base::CreateDirectory(Folder(id)));
    leveldb_env::Options options;
    options.create_if_missing = true;
    std::unique_ptr<leveldb::DB> database;
    EXPECT_TRUE(
        leveldb_env::OpenDB(options, Folder(id).AsUTF8Unsafe(), &database)
            .ok());
    for (const auto& [key, value] : values) {
      EXPECT_TRUE(database->Put(leveldb::WriteOptions(), key, value).ok());
    }
    return database;
  }

  void Preferences(const char* text) {
    ASSERT_TRUE(
        base::WriteFile(source_.path.AppendASCII("Secure Preferences"), text));
  }

  base::test::TaskEnvironment task_environment_;
  base::ScopedTempDir dir_;
  ImportSource source_;
};

TEST_F(UBlockImportTest, ReadsOnlyWhatThePersonChose) {
  Write(kHelium, {
                     {"selectedFilterLists", R"(["user-filters","easylist"])"},
                     {"user-filters", R"("example.test##.ad")"},
                     {"netWhitelist", R"(["shop.test"])"},
                     {"collapseBlocked", "false"},
                     {"requestStats", R"({"blockedCount":5})"},
                     {"cache/compiled/easylist", R"("large")"},
                     {"hiddenSettings",
                      R"({"userResourcesLocation":"https://code.test/a.js"})"},
                 });
  EXPECT_EQ(ReadUBlockSettings(source_.path, kHelium), ParseJsonDict(R"json({
    "selectedFilterLists": ["user-filters", "easylist"],
    "user-filters": "example.test##.ad",
    "netWhitelist": ["shop.test"],
    "collapseBlocked": false
  })json"));
}

TEST_F(UBlockImportTest, LeavesHeliumsOwnListsBehind) {
  Write(
      kHelium,
      {
          {"selectedFilterLists",
           R"(["helium-unbreak","easylist",
                 "https://services.helium.imput.net/ubo/a.txt",
                 "https://lists.test/mine.txt"])"},
          {"importedLists", R"(["https://services.helium.imput.net/ubo/a.txt",
                                  "https://lists.test/mine.txt"])"},
          {"externalLists",
           R"("https://services.helium.imput.net/ubo/a.txt\nhttps://lists.test/mine.txt")"},
      });
  EXPECT_EQ(ReadUBlockSettings(source_.path, kHelium), ParseJsonDict(R"json({
    "selectedFilterLists": ["easylist", "https://lists.test/mine.txt"],
    "importedLists": ["https://lists.test/mine.txt"],
    "externalLists": "https://lists.test/mine.txt"
  })json"));
}

TEST_F(UBlockImportTest, ReadsWhileTheSourceBrowserRuns) {
  const auto running = Write(kHelium, {{"user-filters", R"("one.test##.ad")"}});
  const auto settings = ReadUBlockSettings(source_.path, kHelium);
  ASSERT_TRUE(settings);
  EXPECT_EQ(*settings->FindString("user-filters"), "one.test##.ad");
  // The source still works, and nothing was added to its folder.
  EXPECT_TRUE(running->Put(leveldb::WriteOptions(), "key", "1").ok());
}

TEST_F(UBlockImportTest, ReportsSettingsItCannotRead) {
  EXPECT_FALSE(ReadUBlockSettings(source_.path, kHelium));
  EXPECT_FALSE(ReadUBlockSettings(source_.path, "../../Default"));
  Write(kHelium, {{"user-filters", "not json"}});
  EXPECT_FALSE(ReadUBlockSettings(source_.path, kHelium));
}

TEST_F(UBlockImportTest, UsesTheCopyThatWasOn) {
  Write(kHelium, {{"user-filters", R"("current.test##.ad")"}});
  Write(kStore, {{"user-filters", R"("old.test##.ad")"}});
  Preferences(R"json({"extensions":{"settings":{
    "blockjmkbacgjkknlgpkjjiijinjdanf":{"location":5,"disable_reasons":[]},
    "cjpalhdlnbpafiamejdnhcphjbkeiagm":{"location":1,"from_webstore":true,
      "disable_reasons":[1]}
  }}})json");
  ImportData data;
  ReadChromiumImport(source_, data);
  EXPECT_TRUE(data.has_ublock);
  ASSERT_TRUE(data.ublock);
  EXPECT_EQ(*data.ublock->FindString("user-filters"), "current.test##.ad");
  // It is built in here, so it is neither offered nor reported as missing.
  EXPECT_TRUE(data.extensions.empty());
  EXPECT_TRUE(data.left_out.empty());
  EXPECT_EQ(CountChromiumImport(source_).at("extensions"), 1);
}

TEST_F(UBlockImportTest, KnowsWhetherThePersonSwitchedItOff) {
  const auto off = [&](const std::string& entry) {
    const std::string json =
        R"json({"extensions":{"settings":{"cjpalhdlnbpafiamejdnhcphjbkeiagm":{
          "location":1,"from_webstore":true,)json" +
        entry + "}}}}";
    Preferences(json.c_str());
    ImportData data;
    ReadChromiumImport(source_, data);
    EXPECT_TRUE(data.has_ublock);
    return data.ublock_off;
  };
  EXPECT_FALSE(off(R"("disable_reasons":[])"));
  EXPECT_TRUE(off(R"("disable_reasons":[1])"));
  EXPECT_TRUE(off(R"("disable_reasons":1)"));
  EXPECT_TRUE(off(R"("state":0)"));
  EXPECT_TRUE(off(R"("blacklist_state":1)"));
  // Chrome does this by itself, for the old manifest version.
  EXPECT_FALSE(off(R"("disable_reasons":[8388608])"));
  EXPECT_FALSE(off(R"("disable_reasons":8388608)"));
  EXPECT_TRUE(off(R"("disable_reasons":[1,8388608])"));

  // One copy that is on is enough.
  Preferences(R"json({"extensions":{"settings":{
    "blockjmkbacgjkknlgpkjjiijinjdanf":{"location":5,"disable_reasons":[]},
    "cjpalhdlnbpafiamejdnhcphjbkeiagm":{"location":1,"from_webstore":true,
      "disable_reasons":[1]}
  }}})json");
  ImportData data;
  ReadChromiumImport(source_, data);
  EXPECT_FALSE(data.ublock_off);
}

TEST_F(UBlockImportTest, IgnoresWhatAnUninstalledCopyLeftBehind) {
  Write(kStore, {{"user-filters", R"("old.test##.ad")"}});
  Preferences(R"json({"extensions":{"settings":{
    "cjpalhdlnbpafiamejdnhcphjbkeiagm":{"account_extension_type":0}
  }}})json");
  ImportData data;
  ReadChromiumImport(source_, data);
  EXPECT_FALSE(data.has_ublock);
  EXPECT_FALSE(data.ublock);
}

TEST_F(UBlockImportTest, ListsEveryExtensionItLeavesOutWithTheReason) {
  Preferences(R"json({"extensions":{"settings":{
    "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa":{"location":1,"from_webstore":true,
      "manifest":{"name":"Store"}},
    "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb":{"location":4,"from_webstore":false,
      "path":"/home/person/code/my-extension","disable_reasons":[1]},
    "cccccccccccccccccccccccccccccccc":{"location":7,"from_webstore":false,
      "manifest":{"name":"From the office"}},
    "dddddddddddddddddddddddddddddddd":{"location":1,"from_webstore":true,
      "manifest":{"name":"Dark","theme":{}}},
    "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee":{"location":1,"from_webstore":true,
      "manifest":{"name":"Harmful"},"blacklist_state":1},
    "ffffffffffffffffffffffffffffffff":{"location":5,
      "manifest":{"name":"PDF Viewer"}},
    "gggggggggggggggggggggggggggggggg":{"disable_reasons":[16777216]}
  }}})json");
  ImportData data;
  ReadChromiumImport(source_, data);
  ASSERT_EQ(data.extensions.size(), 1u);
  EXPECT_EQ(data.extensions[0].name, "Store");
  std::map<std::string, std::string> reasons;
  for (const auto& extension : data.left_out) {
    reasons[extension.name] = extension.reason;
    EXPECT_EQ(extension.disabled, extension.name == "my-extension");
  }
  EXPECT_EQ(reasons, (std::map<std::string, std::string>{
                         {"Dark", "theme"},
                         {"From the office", "other"},
                         {"Harmful", "blocked"},
                         {"my-extension", "folder"},
                     }));
}

}  // namespace
}  // namespace squishy_shell
