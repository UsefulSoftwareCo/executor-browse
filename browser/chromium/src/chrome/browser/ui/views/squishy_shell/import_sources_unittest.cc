// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/squishy_shell/import_sources.h"

#include <set>
#include <string>
#include <string_view>

#include "base/files/file_util.h"
#include "base/files/scoped_temp_dir.h"
#include "base/strings/string_util.h"
#include "build/build_config.h"
#include "testing/gtest/include/gtest/gtest.h"

#if BUILDFLAG(IS_POSIX)
#include <sys/stat.h>
#endif

namespace squishy_shell {
namespace {

using import_sources_internal::DiscoverInRoots;

class ImportSourcesTest : public testing::Test {
 protected:
  void SetUp() override {
    ASSERT_TRUE(temp_.CreateUniqueTempDir());
    root_ = base::MakeAbsoluteFilePath(temp_.GetPath());
    ASSERT_FALSE(root_.empty());
  }

  base::FilePath Path(std::string_view path) const {
    return root_.AppendASCII(path).NormalizePathSeparators();
  }

  void Write(std::string_view relative, std::string_view data = "data") {
    auto file = Path(relative);
    ASSERT_TRUE(base::CreateDirectory(file.DirName()));
    ASSERT_TRUE(base::WriteFile(file, data));
  }

  base::ScopedTempDir temp_;
  base::FilePath root_;
};

TEST_F(ImportSourcesTest, FileReadsAreBoundedAndRequireRegularFiles) {
  Write("files/metadata", "content");
  EXPECT_EQ(ReadImportFile(Path("files/metadata"), 7), "content");
  EXPECT_TRUE(ReadImportFile(Path("files/metadata"), 6).empty());
  EXPECT_TRUE(ReadImportFile(Path("files"), 10).empty());
  EXPECT_TRUE(ReadImportFile(Path("files/../files/metadata"), 10).empty());
  EXPECT_TRUE(ReadImportFile(Path("absent"), 10).empty());
  Write("files/History-wal", "");
  EXPECT_FALSE(IsImportFile(Path("files/History-wal")));
  EXPECT_TRUE(IsImportFile(Path("files/History-wal"), true));
  EXPECT_FALSE(IsImportFile(Path("files"), true));
#if BUILDFLAG(IS_POSIX)
  const auto pipe = Path("files/pipe");
  ASSERT_EQ(mkfifo(pipe.value().c_str(), 0600), 0);
  EXPECT_FALSE(IsImportFile(pipe, true));
#endif
}

TEST_F(ImportSourcesTest, EmptyUnrelatedAndEphemeralProfilesAreOmitted) {
  EXPECT_TRUE(DiscoverInRoots({{"chrome", "Chrome", root_}}, "").empty());
  Write("Default/Bookmarks", "");
  Write("Profile 1/Preferences");
  Write("Profile 2/History");
  Write("System Profile/Bookmarks");
  Write("Guest Profile/Bookmarks");
  Write("Cache/History");
  Write("Local State", R"({"profile":{"info_cache":{
    "Profile 2":{"is_ephemeral":true},
    "../outside":{"name":"Untrusted"}
  }}})");
  EXPECT_TRUE(DiscoverInRoots({{"chrome", "Chrome", root_}}, "").empty());
}

TEST_F(ImportSourcesTest, ChromiumLabelsOrderCapabilitiesAndStableOpaqueIds) {
  Write("Default/AccountBookmarks");
  Write("Default/History");
  Write("Profile 7/Web Data");
  Write("Profile 7/Secure Preferences");
  ASSERT_TRUE(base::CreateDirectory(Path("Profile 7/Extensions")));
  Write("Local State", R"({"profile":{"info_cache":{
    "Default":{"name":"Personal"},
    "Profile 7":{"name":"Work","active_time":1650000000}
  }}})");
  auto old = base::Time::FromSecondsSinceUnixEpoch(1600000000);
  for (auto file : {"Default/AccountBookmarks", "Default/History",
                    "Profile 7/Web Data", "Profile 7/Secure Preferences"}) {
    ASSERT_TRUE(base::TouchFile(Path(file), old, old));
  }
  auto discover = [&] {
    return DiscoverInRoots({{"chrome", "Chrome", root_}}, "Google Chrome.app");
  };
  auto profiles = discover();
  ASSERT_EQ(profiles.size(), 2u);
  EXPECT_EQ(profiles[0].profile, "Work");
  EXPECT_EQ(profiles[0].path, Path("Profile 7"));
  EXPECT_EQ(profiles[0].last_used,
            base::Time::FromSecondsSinceUnixEpoch(1650000000));
  EXPECT_EQ(profiles[0].kinds,
            (std::set<std::string>{"addresses", "extensions"}));
  EXPECT_EQ(profiles[1].profile, "Personal");
  EXPECT_EQ(profiles[1].kinds, (std::set<std::string>{"bookmarks", "history"}));
  EXPECT_TRUE(profiles[0].is_default);
  EXPECT_TRUE(profiles[1].is_default);
  EXPECT_NE(profiles[0].id, profiles[1].id);
  EXPECT_EQ(profiles[0].id.size(), 64u);
  EXPECT_TRUE(base::ContainsOnlyChars(profiles[0].id, "0123456789abcdef"));
  Write("Local State", R"({"profile":{"info_cache":{
    "Profile 7":{"name":"Renamed","active_time":1650000000}
  }}})");
  auto renamed = discover();
  ASSERT_EQ(renamed.size(), 2u);
  EXPECT_EQ(renamed[0].id, profiles[0].id);
  EXPECT_EQ(renamed[0].profile, "Renamed");
}

TEST_F(ImportSourcesTest, OffersExtensionsThatHaveNoInstalledFiles) {
  Write("Default/Preferences");
  EXPECT_TRUE(DiscoverInRoots({{"helium", "Helium", root_}}, "").empty());
  ASSERT_TRUE(base::CreateDirectory(Path("Default/Local Extension Settings")));
  const auto sources = DiscoverInRoots({{"helium", "Helium", root_}}, "");
  ASSERT_EQ(sources.size(), 1u);
  EXPECT_EQ(sources[0].kinds, (std::set<std::string>{"extensions"}));
}

TEST_F(ImportSourcesTest, FirefoxProfilePathsAreNeverTrustedAsInput) {
  Write("outside/places.sqlite");
  Write("Firefox/Profiles/abcd.default/places.sqlite");
  Write("Firefox/invalid/places.sqlite");
  Write("Firefox/Profiles/ignored/places.sqlite");
  Write("Firefox/local/autofill-profiles.json");
  Write("Firefox/profiles.ini",
        "[Profile0]\nName=Home\nIsRelative=1\nPath=Profiles/abcd.default\n"
        "[Profile1]\nName=Work\nIsRelative=1\nPath=local\n"
        "[Profile2]\nName=Hidden\nIsRelative=0\nPath=invalid\n"
        "[Profile3]\nName=Outside\nIsRelative=1\nPath=../outside\n");
  auto profiles = DiscoverInRoots({{"firefox", "Firefox", Path("Firefox")}},
                                  "Microsoft Edge");
  ASSERT_EQ(profiles.size(), 2u);
  for (const auto& source : profiles) {
    EXPECT_FALSE(source.is_default);
    if (source.profile == "Work") {
      EXPECT_EQ(source.kinds, (std::set<std::string>{"addresses"}));
    } else {
      EXPECT_EQ(source.profile, "Home");
      EXPECT_EQ(source.kinds, (std::set<std::string>{"bookmarks", "history"}));
    }
  }
}

TEST_F(ImportSourcesTest, InvalidMetadataDoesNotHideAvailableData) {
  Write("Chrome/Local State", "not JSON");
  Write("Chrome/Default/Bookmarks");
  Write("Safari/Bookmarks.plist");
  auto profiles = DiscoverInRoots({{"chrome", "Chrome", Path("Chrome")},
                                   {"safari", "Safari", Path("Safari")}},
                                  "Safari");
  ASSERT_EQ(profiles.size(), 2u);
  for (const auto& profile : profiles) {
    EXPECT_EQ(profile.kinds, (std::set<std::string>{"bookmarks"}));
    EXPECT_EQ(profile.profile, "Default");
    EXPECT_EQ(profile.is_default, profile.browser == "safari");
  }
}

TEST_F(ImportSourcesTest, DetectsCookieDatabases) {
  Write("Chrome/Default/Network/Cookies");
  Write("Chrome/Profile 1/Cookies");
  Write("Chrome/Profile 2/Network/Cookies", "");
  auto profiles = DiscoverInRoots({{"chrome", "Chrome", Path("Chrome")}}, "");
  ASSERT_EQ(profiles.size(), 2u);
  for (const auto& profile : profiles) {
    EXPECT_EQ(profile.kinds, (std::set<std::string>{"cookies"}));
  }
  Write("Firefox/profiles.ini",
        "[Profile0]\nName=Main\nIsRelative=1\nPath=main\n");
  Write("Firefox/main/cookies.sqlite");
  auto firefox = DiscoverInRoots({{"firefox", "Firefox", Path("Firefox")}}, "");
  ASSERT_EQ(firefox.size(), 1u);
  EXPECT_EQ(firefox[0].kinds, (std::set<std::string>{"cookies"}));
  // Safari's binary cookie store isn't supported.
  Write("Safari/Cookies");
  Write("Safari/cookies.sqlite");
  EXPECT_TRUE(
      DiscoverInRoots({{"safari", "Safari", Path("Safari")}}, "").empty());
}

#if BUILDFLAG(IS_POSIX)
TEST_F(ImportSourcesTest, FollowsLinkedDirectoriesButNotLinkedFiles) {
  Write("elsewhere/History");
  Write("elsewhere/Bookmarks");
  ASSERT_TRUE(base::CreateDirectory(Path("Chrome/Default")));
  ASSERT_TRUE(base::CreateSymbolicLink(Path("elsewhere/History"),
                                       Path("Chrome/Default/History")));
  ASSERT_TRUE(
      base::CreateSymbolicLink(Path("elsewhere"), Path("Chrome/Profile 2")));
  ASSERT_TRUE(base::CreateSymbolicLink(Path("Chrome"), Path("Browser")));
  // A source file that is itself a link is never read.
  EXPECT_FALSE(IsImportFile(Path("Chrome/Default/History")));
  EXPECT_TRUE(ReadImportFile(Path("Chrome/Default/History"), 10).empty());
  // A symlinked profile directory (e.g. moved to another volume) is fine.
  EXPECT_TRUE(IsImportFile(Path("Chrome/Profile 2/History")));
  EXPECT_TRUE(IsImportFile(Path("Browser/Profile 2/History")));

  auto profiles = DiscoverInRoots({{"chrome", "Chrome", Path("Chrome")}}, "");
  ASSERT_EQ(profiles.size(), 1u);
  EXPECT_EQ(profiles[0].path, Path("Chrome/Profile 2"));
  EXPECT_EQ(profiles[0].kinds, (std::set<std::string>{"bookmarks", "history"}));

  // A symlinked user data directory works too, and two roots that resolve to
  // one directory list each profile once.
  auto linked = DiscoverInRoots({{"chrome", "Chrome", Path("Browser")},
                                 {"chrome", "Chrome", Path("Chrome")}},
                                "");
  ASSERT_EQ(linked.size(), 1u);
  EXPECT_EQ(linked[0].path, Path("Browser/Profile 2"));
}
#endif

}  // namespace
}  // namespace squishy_shell
