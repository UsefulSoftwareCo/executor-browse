// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/executor/squishy_sync/sync_bookmarks.h"

#include <algorithm>
#include <map>
#include <memory>
#include <optional>
#include <set>
#include <string>
#include <vector>

#include "base/at_exit.h"
#include "base/command_line.h"
#include "base/files/file_path.h"
#include "base/i18n/icu_util.h"
#include "base/memory/ref_counted_memory.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/single_thread_task_executor.h"
#include "base/uuid.h"
#include "components/bookmarks/browser/bookmark_client.h"
#include "components/bookmarks/browser/bookmark_model.h"
#include "components/bookmarks/browser/bookmark_node.h"
#include "components/bookmarks/common/bookmark_metrics.h"
#include "components/strings/grit/components_strings.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "ui/base/resource/resource_bundle.h"
#include "ui/gfx/image/image.h"
#include "url/gurl.h"

namespace squishy_sync {
namespace {

using bookmarks::BookmarkModel;
using bookmarks::BookmarkNode;

// The permanent folders' English titles, without locale packs.
class Titles : public ui::ResourceBundle::Delegate {
 public:
  base::FilePath GetPathForResourcePack(const base::FilePath&,
                                        ui::ResourceScaleFactor) override {
    return {};
  }
  gfx::Image GetImageNamed(int) override { return {}; }
  gfx::Image GetNativeImageNamed(int) override { return {}; }
  bool HasDataResource(int) const override { return false; }
  scoped_refptr<base::RefCountedMemory> LoadDataResourceBytes(
      int,
      ui::ResourceScaleFactor) override {
    return nullptr;
  }
  std::optional<std::string> LoadDataResourceString(int) override {
    return std::nullopt;
  }
  bool GetRawDataResource(int,
                          ui::ResourceScaleFactor,
                          std::string_view*) const override {
    return false;
  }
  bool GetLocalizedString(int id, std::u16string* value) const override {
    switch (id) {
      case IDS_BOOKMARK_BAR_FOLDER_NAME:
        *value = u"Bookmarks bar";
        break;
      case IDS_BOOKMARK_BAR_OTHER_FOLDER_NAME:
        *value = u"Other bookmarks";
        break;
      case IDS_BOOKMARK_BAR_MOBILE_FOLDER_NAME:
        *value = u"Mobile bookmarks";
        break;
      default:
        value->clear();
    }
    return true;
  }
};

// A local-only model: no sync, no managed or account folders.
class Client : public bookmarks::BookmarkClient {
 public:
  bookmarks::LoadManagedNodeCallback GetLoadManagedNodeCallback() override {
    return {};
  }
  bool IsSyncFeatureEnabledIncludingBookmarks() override { return false; }
  bool CanSetPermanentNodeTitle(const BookmarkNode*) override { return false; }
  bool IsNodeManaged(const BookmarkNode*) override { return false; }
  bookmarks::BookmarkFormFactor GetBookmarkFormFactor() override {
    return bookmarks::BookmarkFormFactor::kDesktop;
  }
  std::string EncodeLocalOrSyncableBookmarkSyncMetadata() override {
    return {};
  }
  std::string EncodeAccountBookmarkSyncMetadata() override { return {}; }
  void DecodeLocalOrSyncableBookmarkSyncMetadata(
      const std::string&,
      const base::RepeatingClosure&) override {}
  DecodeAccountBookmarkSyncMetadataResult DecodeAccountBookmarkSyncMetadata(
      const std::string&,
      const base::RepeatingClosure&) override {
    return DecodeAccountBookmarkSyncMetadataResult::kSuccess;
  }
  void OnBookmarkNodeRemovedUndoable(
      const BookmarkNode*,
      size_t,
      std::unique_ptr<BookmarkNode>) override {}
  void SchedulePersistentTimerForDailyMetrics(
      base::RepeatingClosure) override {}
  void GetEncryptor(
      base::OnceCallback<void(scoped_refptr<os_crypt_async::Encryptor>)>)
      override {}
};

// What gtest_main leaves out (with each test's AtExitManager): ResourceBundle
// reads the command line when it is created, and the model's title index
// normalizes with ICU.
bool InitProcess() {
  static const bool initialized = [] {
    base::CommandLine::Init(0, nullptr);
    return base::i18n::InitializeICU();
  }();
  return initialized;
}

std::unique_ptr<BookmarkModel> CreateModel() {
  auto model = std::make_unique<BookmarkModel>(std::make_unique<Client>());
  model->LoadEmptyForTest();
  return model;
}

v1::SyncedBookmark Remote(std::string id,
                          std::string title,
                          std::string url,
                          std::string folder,
                          double updated_at = 100) {
  return {{std::move(id), std::move(title), std::move(url), std::move(folder)},
          updated_at};
}

class SquishySyncBookmarksTest : public testing::Test {
 protected:
  SquishySyncBookmarksTest()
      : bundle_(&titles_),
        swap_(&bundle_),
        model_(CreateModel()) {}

  BookmarkModel& model() { return *model_; }
  const BookmarkNode* bar() { return model_->bookmark_bar_node(); }
  const BookmarkNode* other() { return model_->other_node(); }

  const BookmarkNode* Add(const BookmarkNode* parent,
                          const std::string& title,
                          const std::string& url) {
    return model_->AddURL(parent, parent->children().size(),
                          base::UTF8ToUTF16(title), GURL(url));
  }
  const BookmarkNode* Folder(const BookmarkNode* parent,
                             const std::string& title) {
    return model_->AddFolder(parent, parent->children().size(),
                             base::UTF8ToUTF16(title));
  }

  std::map<std::string, v1::BookmarkItem> Items() {
    std::map<std::string, v1::BookmarkItem> items;
    for (auto& [id, local] : CollectBookmarks(*model_)) {
      items.emplace(id, local.item);
    }
    return items;
  }

  std::vector<std::string> Apply(std::vector<v1::SyncedBookmark> items,
                                 std::vector<v1::ItemDelete> deletes = {},
                                 std::set<std::string> offered = {},
                                 double changed_at = 0) {
    return ApplyRemoteBookmarks(*model_, items, deletes, std::move(offered),
                                changed_at, synced_);
  }

  size_t Count(const std::string& url) {
    return model_->GetNodesByURL(GURL(url)).size();
  }

  base::AtExitManager at_exit_;
  const bool process_ = InitProcess();
  base::SingleThreadTaskExecutor task_executor_;
  Titles titles_;
  ui::ResourceBundle bundle_;
  ui::ResourceBundle::SharedInstanceSwapperForTesting swap_;
  std::unique_ptr<BookmarkModel> model_;
  std::map<std::string, std::string> synced_;
};

TEST_F(SquishySyncBookmarksTest, LocalBookmarksAreItemsWithFolderPaths) {
  const BookmarkNode* top = Add(bar(), "Top", "https://top.example/");
  const BookmarkNode* work = Folder(bar(), "Work");
  const BookmarkNode* docs = Folder(work, "Docs");
  const BookmarkNode* deep = Add(docs, " Deep\tdoc ", "https://deep.example/");
  Add(other(), "Elsewhere", "https://other.example/");
  // Only web URLs are items; folders are only paths.
  Add(bar(), "Bookmarklet", "javascript:void(0)");
  Add(bar(), "Settings", "chrome://settings");

  const auto items = Items();
  ASSERT_EQ(3u, items.size());
  const std::string top_id = top->uuid().AsLowercaseString();
  EXPECT_EQ((v1::BookmarkItem{top_id, "Top", "https://top.example/",
                              "Bookmarks bar"}),
            items.at(top_id));
  // Titles are cleaned as items.js cleans them.
  EXPECT_EQ((v1::BookmarkItem{deep->uuid().AsLowercaseString(), "Deep doc",
                              "https://deep.example/",
                              "Bookmarks bar / Work / Docs"}),
            items.at(deep->uuid().AsLowercaseString()));
  EXPECT_TRUE(std::ranges::any_of(items, [](const auto& entry) {
    return entry.second.folder == "Other bookmarks";
  }));
}

TEST_F(SquishySyncBookmarksTest, RemoteItemsCreateTheirFoldersOnce) {
  const auto applied = Apply({
      Remote("ext:1", "One", "https://one.example/", "Other bookmarks / A / B"),
      Remote("ext:2", "Two", "https://two.example/", "Other Bookmarks / A / B"),
      Remote("ext:3", "Bar", "https://bar.example/", ""),
      // An unknown root is a folder in the bookmark bar, as items.js does.
      Remote("ext:4", "Odd", "https://odd.example/", "Somewhere / C"),
      Remote("ext:5", "Mobile", "https://mobile.example/", "synced"),
  });
  EXPECT_EQ(5u, applied.size());
  ASSERT_EQ(1u, other()->children().size());
  const BookmarkNode* a = other()->children()[0].get();
  EXPECT_EQ(u"A", a->GetTitle());
  ASSERT_EQ(1u, a->children().size());
  const BookmarkNode* b = a->children()[0].get();
  EXPECT_EQ(u"B", b->GetTitle());
  EXPECT_EQ(2u, b->children().size());

  ASSERT_EQ(2u, bar()->children().size());
  EXPECT_EQ(GURL("https://bar.example/"), bar()->children()[0]->url());
  EXPECT_EQ(u"Somewhere", bar()->children()[1]->GetTitle());
  EXPECT_EQ(1u, model().mobile_node()->children().size());

  // The items read back under the ids the daemon knows, with this browser's
  // own folder names.
  const auto items = Items();
  EXPECT_EQ("Other bookmarks / A / B", items.at("ext:2").folder);
  EXPECT_EQ("Bookmarks bar / Somewhere / C", items.at("ext:4").folder);
  EXPECT_EQ(v1::BookmarkDigest(items.at("ext:1")), synced_.at("ext:1"));
  // Nothing differs from what the daemon has: nothing is sent back.
  EXPECT_TRUE(v1::DiffBookmarks(synced_, items).upserts.empty());
}

TEST_F(SquishySyncBookmarksTest, ReapplyingTheSameItemsChangesNothing) {
  const std::vector<v1::SyncedBookmark> page = {
      Remote("ext:1", "One", "https://one.example/", "Other bookmarks / A")};
  Apply(page);
  const auto before = Items();
  // A replay after a restart, before the cursor was saved.
  Apply(page);
  EXPECT_EQ(before, Items());
  EXPECT_EQ(1u, Count("https://one.example/"));
  EXPECT_EQ(1u, other()->children().size());
}

TEST_F(SquishySyncBookmarksTest, ANativeUuidIdBecomesTheNodesUuid) {
  const std::string id = base::Uuid::GenerateRandomV4().AsLowercaseString();
  Apply({Remote(id, "Peer", "https://peer.example/", "Bookmarks bar")});
  ASSERT_EQ(1u, bar()->children().size());
  const BookmarkNode* node = bar()->children()[0].get();
  EXPECT_EQ(id, node->uuid().AsLowercaseString());
  std::string meta;
  EXPECT_FALSE(node->GetMetaInfo(kBookmarkItemIdKey, &meta));
  EXPECT_TRUE(Items().contains(id));
}

TEST_F(SquishySyncBookmarksTest, RemoteEditsUpdateAndMoveInPlace) {
  Apply({Remote("ext:1", "One", "https://one.example/", "Bookmarks bar")});
  const BookmarkNode* node = bar()->children()[0].get();
  Apply({Remote("ext:1", "Renamed", "https://one.example/moved",
                "Other bookmarks / Archive", 200)});
  EXPECT_TRUE(bar()->children().empty());
  ASSERT_EQ(1u, other()->children().size());
  const BookmarkNode* archive = other()->children()[0].get();
  ASSERT_EQ(1u, archive->children().size());
  // The same node, so its UUID and meta info stay.
  EXPECT_EQ(node, archive->children()[0].get());
  EXPECT_EQ(u"Renamed", node->GetTitle());
  EXPECT_EQ(GURL("https://one.example/moved"), node->url());
  EXPECT_EQ(1u, Items().size());
}

TEST_F(SquishySyncBookmarksTest, RemoteDeletesRemoveTheBookmarkTheyName) {
  const BookmarkNode* mine = Add(bar(), "Mine", "https://mine.example/");
  const std::string mine_id = mine->uuid().AsLowercaseString();
  synced_[mine_id] = v1::BookmarkDigest(Items().at(mine_id));
  Apply({Remote("ext:1", "Theirs", "https://theirs.example/", "")});
  ASSERT_EQ(2u, bar()->children().size());

  // By the native UUID or the remote id it got.
  const auto applied = Apply({}, {{mine_id, 300}, {"ext:1", 300}, {"gone", 1}});
  EXPECT_TRUE(bar()->children().empty());
  EXPECT_TRUE(synced_.empty());
  EXPECT_EQ(3u, applied.size());
}

TEST_F(SquishySyncBookmarksTest, AdoptsAnUnsyncedLocalTwinInsteadOfDuplicating) {
  // Both sides had this bookmark before they first synced.
  const BookmarkNode* twin = Add(other(), "Same", "https://same.example/");
  const std::string own_id = twin->uuid().AsLowercaseString();
  Apply({Remote("ext:9", "Same", "https://same.example/", "Other bookmarks")});
  EXPECT_EQ(1u, Count("https://same.example/"));
  std::string meta;
  ASSERT_TRUE(twin->GetMetaInfo(kBookmarkItemIdKey, &meta));
  EXPECT_EQ("ext:9", meta);
  const auto items = Items();
  EXPECT_TRUE(items.contains("ext:9"));
  EXPECT_FALSE(items.contains(own_id));
  // Nothing new to send: the daemon has the item.
  const v1::BookmarkChanges changes = v1::DiffBookmarks(synced_, items);
  EXPECT_TRUE(changes.upserts.empty());
  EXPECT_TRUE(changes.deletes.empty());
}

TEST_F(SquishySyncBookmarksTest, NeverAdoptsABookmarkTheDaemonAlreadyHas) {
  const BookmarkNode* offered = Add(other(), "Same", "https://same.example/");
  const std::string own_id = offered->uuid().AsLowercaseString();
  Apply({Remote("ext:9", "Same", "https://same.example/", "Other bookmarks")},
        {}, {own_id});
  // Two items in the daemon are two bookmarks here.
  EXPECT_EQ(2u, Count("https://same.example/"));
  std::string meta;
  EXPECT_FALSE(offered->GetMetaInfo(kBookmarkItemIdKey, &meta));
  // Nor one in another folder.
  Add(bar(), "Elsewhere", "https://elsewhere.example/");
  Apply({Remote("ext:10", "Elsewhere", "https://elsewhere.example/",
                "Other bookmarks")});
  EXPECT_EQ(2u, Count("https://elsewhere.example/"));
}

TEST_F(SquishySyncBookmarksTest, ANewerLocalEditWins) {
  Apply({Remote("ext:1", "One", "https://one.example/", "Bookmarks bar")});
  const BookmarkNode* node = bar()->children()[0].get();
  model().SetTitle(node, u"Local edit",
                   bookmarks::metrics::BookmarkEditSource::kUser);
  // Edited at 500: an older remote write and deletion lose.
  EXPECT_TRUE(
      Apply({Remote("ext:1", "Stale", "https://one.example/", "", 400)}, {},
            {"ext:1"}, 500)
          .empty());
  EXPECT_EQ(u"Local edit", node->GetTitle());
  EXPECT_TRUE(Apply({}, {{"ext:1", 450}}, {"ext:1"}, 500).empty());
  EXPECT_EQ(1u, bar()->children().size());
  // The item is no longer the daemon's: it is sent again, outranking the
  // deletion.
  EXPECT_FALSE(synced_.contains("ext:1"));
  EXPECT_EQ(std::vector<std::string>{"ext:1"},
            v1::DiffBookmarks(synced_, Items()).upserts);
  // A newer remote write wins over the edit.
  Apply({Remote("ext:1", "Newest", "https://one.example/", "", 600)}, {},
        {"ext:1"}, 500);
  EXPECT_EQ(u"Newest", node->GetTitle());
}

TEST_F(SquishySyncBookmarksTest, ACopiedRemoteBookmarkIsItsOwnItem) {
  Apply({Remote("ext:1", "One", "https://one.example/", "Bookmarks bar")});
  // A copy keeps the meta info, so two nodes claim one id.
  const BookmarkNode* original = bar()->children()[0].get();
  const BookmarkNode* copy = Add(other(), "One", "https://one.example/");
  model().SetNodeMetaInfo(copy, kBookmarkItemIdKey, "ext:1");
  const auto items = Items();
  ASSERT_EQ(2u, items.size());
  EXPECT_EQ("Bookmarks bar", items.at("ext:1").folder);
  EXPECT_TRUE(items.contains(copy->uuid().AsLowercaseString()));
  EXPECT_NE(original, copy);
}

TEST_F(SquishySyncBookmarksTest, RefusesItemsTheDaemonWouldRefuse) {
  EXPECT_TRUE(Apply({Remote("ext:1", "JS", "javascript:alert(1)", "")}).empty());
  EXPECT_TRUE(Apply({Remote("", "No id", "https://a.example/", "")}).empty());
  EXPECT_TRUE(bar()->children().empty());
}

}  // namespace
}  // namespace squishy_sync
