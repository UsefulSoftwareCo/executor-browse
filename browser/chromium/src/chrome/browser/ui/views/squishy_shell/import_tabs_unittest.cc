// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/squishy_shell/import_tabs.h"

#include <algorithm>
#include <cstdint>
#include <initializer_list>
#include <optional>
#include <string>
#include <string_view>

#include "base/containers/span.h"
#include "base/containers/span_reader.h"
#include "base/files/file_util.h"
#include "base/files/scoped_temp_dir.h"
#include "base/numerics/byte_conversions.h"
#include "base/pickle.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_view_util.h"
#include "base/time/time.h"
#include "build/build_config.h"
#include "testing/gtest/include/gtest/gtest.h"

namespace squishy_shell {
namespace {

// Synthetic Chromium tab metadata, containing only navigation URL and title.
struct Snapshot {
  std::string bytes = std::string("SNSS\x03\0\0\0", 8);

  void Record(uint8_t kind, std::string_view payload) {
    bytes.append(
        base::as_string_view(base::U16ToLittleEndian(payload.size() + 1)));
    bytes.push_back(kind);
    bytes.append(payload);
  }

  void Command(uint8_t kind, std::initializer_list<int> fields) {
    std::string data;
    for (int field : fields) {
      data.append(base::as_string_view(base::I32ToLittleEndian(field)));
    }
    Record(kind, data);
  }

  void Navigation(int tab, int index, std::string_view url) {
    base::Pickle pickle;
    pickle.WriteInt(tab);
    pickle.WriteInt(index);
    pickle.WriteString(url);
    pickle.WriteString16(u"Page");
    Record(6, pickle.AsStringView());
  }

  void Tab(int id, int position, std::string_view address, int window = 1) {
    Command(0, {window, id});
    Command(2, {id, position});
    Navigation(id, 0, address);
    Command(7, {id, 0});
  }
};

// Re-frames a cleartext snapshot as Sessions_Encrypted (version 5) with a
// stand-in cipher: "v10" + each record XORed with 0x5a.
std::string Encrypt(const std::string& snapshot) {
  std::string out("SNSS\x05\0\0\0", 8);
  base::SpanReader input(base::as_byte_span(snapshot));
  EXPECT_TRUE(input.Skip(8u));
  while (input.remaining()) {
    auto size = input.ReadU16LittleEndian();
    auto record = input.Read(*size);
    std::string sealed = "v10";
    for (uint8_t byte : *record) {
      sealed.push_back(static_cast<char>(byte ^ 0x5a));
    }
    out.append(base::as_string_view(
        base::U32ToLittleEndian(static_cast<uint32_t>(sealed.size()))));
    out.append(sealed);
  }
  return out;
}

std::optional<std::string> Decrypt(base::span<const uint8_t> sealed) {
  if (sealed.size() < 3 || base::as_string_view(sealed.first<3>()) != "v10") {
    return std::nullopt;
  }
  std::string out;
  for (uint8_t byte : sealed.subspan(3u)) {
    out.push_back(static_cast<char>(byte ^ 0x5a));
  }
  return out;
}

void Lz4Length(std::string& out, size_t extra) {
  for (; extra >= 255; extra -= 255) {
    out.push_back('\xff');
  }
  out.push_back(static_cast<char>(extra));
}

// One LZ4 block sequence. The final sequence of a block has no match.
std::string Lz4Sequence(std::string_view literals,
                        uint16_t offset = 0,
                        size_t match = 0) {
  std::string out;
  const size_t extra = offset ? match - 4 : 0;
  out.push_back(static_cast<char>((std::min<size_t>(literals.size(), 15) << 4) |
                                  std::min<size_t>(extra, 15)));
  if (literals.size() >= 15) {
    Lz4Length(out, literals.size() - 15);
  }
  out.append(literals);
  if (offset) {
    out.append(base::as_string_view(base::U16ToLittleEndian(offset)));
    if (extra >= 15) {
      Lz4Length(out, extra - 15);
    }
  }
  return out;
}

std::string MozLz4(size_t size, std::string_view block) {
  std::string out("mozLz40\0", 8);
  out.append(base::as_string_view(
      base::U32ToLittleEndian(static_cast<uint32_t>(size))));
  out.append(block);
  return out;
}

class ImportTabsTest : public testing::Test {
 public:
  void SetUp() override {
    ASSERT_TRUE(temp_.CreateUniqueTempDir());
    auto root = base::MakeAbsoluteFilePath(temp_.GetPath());
    ASSERT_FALSE(root.empty());
    source_.browser = "chrome";
    source_.path = root.AppendASCII("User Data").AppendASCII("Default");
    source_.kinds = {"tabs", "pinnedTabs"};
    sessions_ = source_.path.AppendASCII("Sessions");
    arc_ = root.AppendASCII("StorableSidebar.json");
    ASSERT_TRUE(base::CreateDirectory(sessions_));
  }

  ImportData Read(bool allow_keychain = true) {
    ImportData data;
    ReadImportTabs(source_, data, allow_keychain);
    return data;
  }

  base::ScopedTempDir temp_;
  base::FilePath sessions_;
  base::FilePath arc_;
  ImportSource source_;
};

TEST_F(ImportTabsTest, SelectedPagesAndPinsKeepWindowOrder) {
  Snapshot snapshot;
  snapshot.Command(9, {1, 0});
  snapshot.Command(9, {2, 0});
  snapshot.Command(9, {3, 3});
  snapshot.Tab(7, 1, "https://example.org/back");
  snapshot.Navigation(7, 1, "https://example.org/current");
  snapshot.Navigation(7, 2, "https://example.org/forward");
  snapshot.Command(7, {7, 1});
  snapshot.Command(24, {7, 0, 1});
  snapshot.Tab(8, 0, "https://example.com/pin");
  snapshot.Command(12, {8, 1});
  snapshot.Tab(9, 2, "https://example.com/closed");
  snapshot.Tab(10, 0, "https://example.com/window", 2);
  snapshot.Tab(11, 0, "https://example.com/devtools", 3);
  snapshot.Command(255, {});
  snapshot.Command(16, {9, 0, 0, 0});
  snapshot.Command(17, {2, 0, 0, 0});
  ASSERT_TRUE(
      base::WriteFile(sessions_.AppendASCII("Tabs_123"), snapshot.bytes));
  EXPECT_FALSE(HasImportTabs(source_));
  ASSERT_TRUE(base::WriteFile(sessions_.AppendASCII("Session_9"), "old"));
  ASSERT_TRUE(
      base::WriteFile(sessions_.AppendASCII("Session_10"), snapshot.bytes));
  EXPECT_TRUE(HasImportTabs(source_));
  auto data = Read();
  EXPECT_TRUE(data.errors.empty());
  ASSERT_EQ(data.tabs.size(), 2u);
  EXPECT_TRUE(data.tabs[0].pinned);
  EXPECT_EQ(data.tabs[0].url.spec(), "https://example.com/pin");
  EXPECT_FALSE(data.tabs[1].pinned);
  EXPECT_EQ(data.tabs[1].url.spec(), "https://example.org/current");
  EXPECT_EQ(data.tabs[1].title, "Page");
  source_.kinds = {"pinnedTabs"};
  data = Read();
  ASSERT_EQ(data.tabs.size(), 1u);
  EXPECT_TRUE(data.tabs.front().pinned);
  source_.kinds = {"tabs"};
  data = Read();
  ASSERT_EQ(data.tabs.size(), 1u);
  EXPECT_FALSE(data.tabs.front().pinned);
}

TEST_F(ImportTabsTest, KeepsLocalAndPrivateNetworkPagesButNotNonWebPages) {
  Snapshot snapshot;
  snapshot.Command(9, {1, 0});
  int id = 1;
  for (const char* url :
       {"chrome://settings/", "about:blank", "file:///tmp/",
        "https://name@example.com/", "http://localhost:3000/",
        "http://127.0.0.1:8080/", "http://192.168.1.10/", "http://nas.local/",
        "https://box.tail1234.ts.net/", "https://example.com/?code=x",
        "https://example.com/#access_token=x",
        "https://example.org/?session_id=1&token=2", "https://example.org/",
        "https://example.org/"}) {
    snapshot.Tab(id, id, url);
    ++id;
  }
  snapshot.Command(255, {});
  ASSERT_TRUE(
      base::WriteFile(sessions_.AppendASCII("Session_20"), snapshot.bytes));
  auto data = Read();
  ASSERT_EQ(data.tabs.size(), 10u);
  EXPECT_EQ(data.tabs.front().url.spec(), "https://name@example.com/");
  EXPECT_EQ(data.tabs[1].url.spec(), "http://localhost:3000/");
  EXPECT_EQ(data.tabs[3].url.spec(), "http://192.168.1.10/");
  EXPECT_EQ(data.tabs[4].url.spec(), "http://nas.local/");
  EXPECT_EQ(data.tabs[6].url.spec(), "https://example.com/?code=x");
  EXPECT_EQ(data.tabs.back().url.spec(), "https://example.org/");
}

TEST_F(ImportTabsTest, IncompleteAndUnsupportedSnapshotsFailClosed) {
  Snapshot snapshot;
  snapshot.Command(9, {1, 0});
  snapshot.Tab(5, 0, "https://example.org/");
  const auto path = sessions_.AppendASCII("Session_1");
  auto expect_error = [&]() {
    ASSERT_TRUE(base::WriteFile(path, snapshot.bytes));
    auto data = Read();
    EXPECT_TRUE(data.tabs.empty());
    EXPECT_TRUE(data.errors.contains("tabs"));
    EXPECT_TRUE(data.errors.contains("pinnedTabs"));
  };
  expect_error();
  snapshot.Command(255, {});
  snapshot.bytes[4] = 5;
  expect_error();
  snapshot.bytes[4] = 3;
  snapshot.bytes.push_back(1);
  expect_error();
}

TEST_F(ImportTabsTest, UnreadableEncryptedSnapshotFallsBackToCleartext) {
  Snapshot snapshot;
  snapshot.Command(9, {1, 0});
  snapshot.Tab(5, 0, "https://example.org/");
  snapshot.Command(255, {});
  ASSERT_TRUE(
      base::WriteFile(sessions_.AppendASCII("Session_9"), snapshot.bytes));
  ASSERT_TRUE(HasImportTabs(source_));
  auto newer = source_.path.AppendASCII("Sessions_Encrypted");
  ASSERT_TRUE(base::CreateDirectory(newer));
  // An invalid header is rejected before any key is requested.
  ASSERT_TRUE(base::WriteFile(newer.AppendASCII("Session_10"), "unused"));
  EXPECT_TRUE(HasImportTabs(source_));
  for (bool allow_keychain : {true, false}) {
    auto data = Read(allow_keychain);
    EXPECT_TRUE(data.errors.empty());
    ASSERT_EQ(data.tabs.size(), 1u);
    EXPECT_EQ(data.tabs.front().url.spec(), "https://example.org/");
  }
}

TEST_F(ImportTabsTest, ReadsEncryptedSessionRecords) {
  Snapshot snapshot;
  snapshot.Command(9, {1, 0});
  snapshot.Tab(5, 1, "https://example.org/");
  snapshot.Tab(6, 0, "https://example.com/pin");
  snapshot.Command(12, {6, 1});
  snapshot.Command(255, {});
  const auto sealed = Encrypt(snapshot.bytes);
  ImportData data;
  ASSERT_TRUE(import_tabs_internal::ReadEncryptedSession(sealed, Decrypt,
                                                         source_, data));
  ASSERT_EQ(data.tabs.size(), 2u);
  EXPECT_TRUE(data.tabs[0].pinned);
  EXPECT_EQ(data.tabs[0].url.spec(), "https://example.com/pin");
  EXPECT_EQ(data.tabs[1].url.spec(), "https://example.org/");
  EXPECT_EQ(data.tabs[1].title, "Page");

  // Cleartext framing, a failed record or a truncated record rejects the file.
  data = {};
  EXPECT_FALSE(import_tabs_internal::ReadEncryptedSession(
      snapshot.bytes, Decrypt, source_, data));
  auto reject = [](base::span<const uint8_t>) -> std::optional<std::string> {
    return std::nullopt;
  };
  EXPECT_FALSE(import_tabs_internal::ReadEncryptedSession(sealed, reject,
                                                          source_, data));
  EXPECT_FALSE(import_tabs_internal::ReadEncryptedSession(
      std::string_view(sealed).substr(0, sealed.size() - 1), Decrypt, source_,
      data));
  EXPECT_TRUE(data.tabs.empty());

  // Inspection never asks for the key, so an encrypted-only profile reports
  // the tab list as unreadable instead of empty.
  auto encrypted = source_.path.AppendASCII("Sessions_Encrypted");
  ASSERT_TRUE(base::CreateDirectory(encrypted));
  ASSERT_TRUE(base::WriteFile(encrypted.AppendASCII("Session_3"), sealed));
  EXPECT_TRUE(HasImportTabs(source_));
  data = Read(/*allow_keychain=*/false);
  EXPECT_TRUE(data.tabs.empty());
  EXPECT_TRUE(data.errors.contains("tabs"));
  EXPECT_TRUE(data.errors.contains("pinnedTabs"));
}

TEST_F(ImportTabsTest, TabLimitReportsOmissionsWithoutARetryableError) {
  Snapshot snapshot;
  snapshot.Command(9, {1, 0});
  for (int i = 1; i <= 501; ++i) {
    snapshot.Tab(i, i, "https://example.com/" + base::NumberToString(i));
  }
  snapshot.Command(255, {});
  ASSERT_TRUE(
      base::WriteFile(sessions_.AppendASCII("Session_1"), snapshot.bytes));
  auto data = Read();
  ASSERT_EQ(data.tabs.size(), 500u);
  EXPECT_EQ(data.tabs.back().url.spec(), "https://example.com/500");
  EXPECT_TRUE(data.errors.empty());
  EXPECT_EQ(data.omitted["tabs"], 1);
  EXPECT_FALSE(data.omitted.contains("pinnedTabs"));
}

TEST_F(ImportTabsTest, TabLimitCountsOnlyUniqueSelectedPagesByCategory) {
  Snapshot snapshot;
  snapshot.Command(9, {1, 0});
  for (int i = 1; i <= 502; ++i) {
    snapshot.Tab(i, i, "https://example.com/" + base::NumberToString(i));
    snapshot.Command(12, {i, 1});
  }
  snapshot.Tab(503, 503, "https://example.com/ordinary");
  snapshot.Tab(504, 504, "https://example.com/ordinary");
  snapshot.Command(255, {});
  ASSERT_TRUE(
      base::WriteFile(sessions_.AppendASCII("Session_1"), snapshot.bytes));
  auto data = Read();
  EXPECT_EQ(data.tabs.size(), 500u);
  EXPECT_TRUE(data.errors.empty());
  EXPECT_EQ(data.omitted["pinnedTabs"], 2);
  EXPECT_EQ(data.omitted["tabs"], 1);
  source_.kinds = {"tabs"};
  data = Read();
  ASSERT_EQ(data.tabs.size(), 1u);
  EXPECT_EQ(data.tabs.front().url.spec(), "https://example.com/ordinary");
  EXPECT_TRUE(data.omitted.empty());
  EXPECT_TRUE(data.errors.empty());
}

TEST_F(ImportTabsTest, ArcKeepsSpaceFoldersPinsAndSelectedProfileOnly) {
  source_.browser = "arc";
  source_.kinds.insert("bookmarks");
  ASSERT_TRUE(base::WriteFile(arc_, R"({
    "sidebar":{"containers":[{"littleBrowser":{}},{"items":[{"id":"else"}],"spaces":[]},
      {"global":{}},{
        "spaces":["1",{"id":"1","title":"Work","profile":{"default":{}},
            "containerIDs":["pinned","pin","unpinned","open"]},
          "2",{"id":"2","title":"Personal",
            "profile":{"custom":{"_0":{"directoryBasename":"Profile 1"}}},
            "newContainerIDs":[{"pinned":{}},"personal"]}],
        "items":["pin",{"id":"pin","childrenIds":["folder","private","live"]},
          "folder",{"id":"folder","title":"Design","data":{"list":{}},
            "childrenIds":["pin","mockups"]},
          "mockups",{"id":"mockups","title":"Custom","data":{"tab":{
            "savedTitle":"Generic","savedURL":"https://example.com/art"}}},
          "private",{"id":"private","isIncognito":true,"data":{"tab":{
            "savedURL":"https://example.com/incognito"}}},
          "live",{"id":"live","data":{"list":{"automaticLiveFolderData":{}}},
            "childrenIds":["feed"]},
          "feed",{"id":"feed","data":{"tab":{"savedURL":"https://example.com/feed"}}},
          "open",{"id":"open","childrenIds":["doc"]},
          "doc",{"id":"doc","data":{"tab":{"savedURL":"https://example.org/docs"}}},
          "personal",{"id":"personal","childrenIds":["study"]},
          "study",{"id":"study","data":{"tab":{"savedURL":"https://example.com/study"}}},
          "top",{"id":"top","childrenIds":["favorite"]},
          "favorite",{"id":"favorite","data":{"tab":{"savedURL":"https://example.com/"}}}],
        "topAppsContainerIDs":[{"default":{}},"top"]
      }]}})"));
  EXPECT_TRUE(HasImportTabs(source_));
  auto data = Read();
  ASSERT_TRUE(data.errors.empty());
  ASSERT_EQ(data.tabs.size(), 3u);
  EXPECT_TRUE(data.tabs[0].pinned);
  EXPECT_TRUE(data.tabs[0].space.empty());
  EXPECT_EQ(data.tabs[1].space, "Work");
  EXPECT_EQ(data.tabs[1].title, "Custom");
  EXPECT_TRUE(data.tabs[1].pinned);
  EXPECT_FALSE(data.tabs[2].pinned);
  EXPECT_EQ(data.tabs[2].space, "Work");
  EXPECT_EQ(data.tabs[2].url.spec(), "https://example.org/docs");
  ASSERT_EQ(data.bookmarks.size(), 2u);
  EXPECT_EQ(data.bookmarks[0].title, "Arc Favorites");
  EXPECT_EQ(data.bookmarks[1].title, "Work");
  ASSERT_EQ(data.bookmarks[1].children.size(), 1u);
  const auto& folder = data.bookmarks[1].children.front();
  EXPECT_EQ(folder.title, "Design");
  ASSERT_EQ(folder.children.size(), 1u);
  EXPECT_EQ(folder.children.front().url.spec(), "https://example.com/art");
  source_.kinds = {"bookmarks"};
  data = Read();
  EXPECT_TRUE(data.tabs.empty());
  EXPECT_EQ(data.bookmarks.size(), 2u);
  source_.path = source_.path.DirName().AppendASCII("Profile 1");
  ASSERT_TRUE(base::CreateDirectory(source_.path));
  source_.kinds = {"pinnedTabs"};
  data = Read();
  ASSERT_EQ(data.tabs.size(), 1u);
  EXPECT_EQ(data.tabs[0].space, "Personal");
  EXPECT_EQ(data.tabs[0].url.spec(), "https://example.com/study");
  EXPECT_TRUE(data.bookmarks.empty());
}

TEST_F(ImportTabsTest, ArcKeepsSeparateSpacesWithIdenticalLabels) {
  source_.browser = "arc";
  ASSERT_TRUE(base::WriteFile(arc_, R"({
    "sidebar":{"containers":[{"global":{}},{
      "spaces":[{"title":"Work","containerIDs":["pinned","one"]},
                {"title":"Work","containerIDs":["pinned","two"]}],
      "items":[{"id":"one","childrenIds":["a"]},
               {"id":"two","childrenIds":["b"]},
               {"id":"a","data":{"tab":{"savedURL":"https://example.org/"}}},
               {"id":"b","data":{"tab":{"savedURL":"https://example.org/"}}}]
    }]}})"));
  auto data = Read();
  ASSERT_EQ(data.tabs.size(), 2u);
  EXPECT_EQ(data.tabs[0].space, "Work");
  EXPECT_EQ(data.tabs[1].space, "Work (2)");
}

TEST_F(ImportTabsTest, FirefoxReadsNewestSessionStore) {
  source_.browser = "firefox";
  EXPECT_FALSE(HasImportTabs(source_));
  const std::string prefix =
      R"({"windows":[{"tabs":[)"
      R"({"pinned":true,"index":1,"entries":[)"
      R"({"url":"https://example.com/pin","title":"Pin"}]},)"
      R"({"index":2,"entries":[{"url":"https://example.org/old"},)"
      R"({"url":"http://localhost:8080/a)";
  const std::string suffix =
      R"(","title":"Dev"},{"url":"https://example.org/forward"}]},)"
      R"({"entries":[{"url":"about:blank"}]},{"entries":[]}]},)"
      R"({"isPrivate":true,"tabs":[{"entries":[)"
      R"({"url":"https://example.com/private"}]}]},)"
      R"({"tabs":[{"entries":[{"url":"https://example.net/a"},)"
      R"({"url":"https://example.net/latest"}]}]}]})";
  // Twenty more "a" bytes come from an overlapping back-reference.
  const std::string json = prefix + std::string(20, 'a') + suffix;
  const std::string block =
      Lz4Sequence(prefix, /*offset=*/1, /*match=*/20) + Lz4Sequence(suffix);
  EXPECT_EQ(import_tabs_internal::DecodeMozLz4(MozLz4(json.size(), block)),
            json);
  EXPECT_FALSE(
      import_tabs_internal::DecodeMozLz4(MozLz4(json.size() + 1, block)));
  EXPECT_FALSE(import_tabs_internal::DecodeMozLz4(
      MozLz4(5, Lz4Sequence("x", /*offset=*/2, /*match=*/4))));
  EXPECT_FALSE(import_tabs_internal::DecodeMozLz4("mozLz40"));

  const auto now = base::Time::Now();
  const auto legacy = source_.path.AppendASCII("sessionstore.js");
  ASSERT_TRUE(base::WriteFile(
      legacy,
      R"({"windows":[{"tabs":[{"entries":[{"url":"https://example.com/js"}]}]}]})"));
  ASSERT_TRUE(
      base::TouchFile(legacy, now - base::Hours(2), now - base::Hours(2)));
  EXPECT_TRUE(HasImportTabs(source_));
  const auto backups = source_.path.AppendASCII("sessionstore-backups");
  ASSERT_TRUE(base::CreateDirectory(backups));
  const auto recovery = backups.AppendASCII("recovery.jsonlz4");
  ASSERT_TRUE(base::WriteFile(recovery, MozLz4(json.size(), block)));
  ASSERT_TRUE(base::TouchFile(recovery, now, now));

  auto data = Read();
  EXPECT_TRUE(data.errors.empty());
  ASSERT_EQ(data.tabs.size(), 3u);
  EXPECT_TRUE(data.tabs[0].pinned);
  EXPECT_EQ(data.tabs[0].title, "Pin");
  EXPECT_FALSE(data.tabs[1].pinned);
  EXPECT_EQ(data.tabs[1].url.spec(),
            "http://localhost:8080/a" + std::string(20, 'a'));
  EXPECT_EQ(data.tabs[1].title, "Dev");
  EXPECT_EQ(data.tabs[2].url.spec(), "https://example.net/latest");

  // A damaged newest store falls back to the older one.
  source_.browser = "zen";
  ASSERT_TRUE(base::WriteFile(recovery, MozLz4(json.size(), "\xff")));
  ASSERT_TRUE(base::TouchFile(recovery, now, now));
  data = Read();
  EXPECT_TRUE(data.errors.empty());
  ASSERT_EQ(data.tabs.size(), 1u);
  EXPECT_EQ(data.tabs[0].url.spec(), "https://example.com/js");

  ASSERT_TRUE(base::DeleteFile(legacy));
  data = Read();
  EXPECT_TRUE(data.tabs.empty());
  EXPECT_TRUE(data.errors.contains("tabs"));
}

#if BUILDFLAG(IS_POSIX)
TEST_F(ImportTabsTest, IgnoresSymlinkedTabFiles) {
  ASSERT_TRUE(base::WriteFile(arc_, "test"));
  ASSERT_TRUE(
      base::CreateSymbolicLink(arc_, sessions_.AppendASCII("Session_12")));
  EXPECT_FALSE(HasImportTabs(source_));
}
#endif

}  // namespace
}  // namespace squishy_shell
