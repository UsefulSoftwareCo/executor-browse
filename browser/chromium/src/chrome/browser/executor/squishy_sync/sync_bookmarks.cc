// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/executor/squishy_sync/sync_bookmarks.h"

#include <algorithm>
#include <optional>
#include <string>
#include <utility>
#include <vector>

#include "base/location.h"
#include "base/strings/utf_string_conversions.h"
#include "base/uuid.h"
#include "components/bookmarks/browser/bookmark_model.h"
#include "components/bookmarks/browser/bookmark_node.h"
#include "components/bookmarks/common/bookmark_metrics.h"
#include "url/gurl.h"

namespace squishy_sync {

namespace {

using bookmarks::BookmarkModel;
using bookmarks::BookmarkNode;

constexpr auto kEditSource = bookmarks::metrics::BookmarkEditSource::kOther;

std::string CleanTitle(const BookmarkNode& node) {
  return v1::CleanItemText(base::UTF16ToUTF8(node.GetTitle()));
}

// The roots, in v1::BookmarkRoot order.
std::vector<const BookmarkNode*> Roots(const BookmarkModel& model) {
  return {model.bookmark_bar_node(), model.other_node(), model.mobile_node()};
}

// The path items.js gives a folder: the titles from its permanent folder
// down, the permanent folder's own title first.
std::string FolderPathOf(const BookmarkModel& model,
                         const BookmarkNode* folder) {
  std::vector<std::string> titles;
  for (const BookmarkNode* node = folder; node && !model.is_root_node(node);
       node = node->parent()) {
    titles.push_back(base::UTF16ToUTF8(node->GetTitle()));
  }
  std::reverse(titles.begin(), titles.end());
  return v1::JoinFolderPath(titles);
}

std::string ItemIdOf(const BookmarkNode& node) {
  std::string id;
  if (node.GetMetaInfo(kBookmarkItemIdKey, &id) && v1::IsValidItemId(id)) {
    return id;
  }
  return node.uuid().AsLowercaseString();
}

void Collect(const BookmarkModel& model,
             const BookmarkNode& folder,
             std::map<std::string, LocalBookmark>& items,
             std::vector<const BookmarkNode*>& displaced) {
  for (const auto& child : folder.children()) {
    if (child->is_folder()) {
      Collect(model, *child, items, displaced);
      continue;
    }
    if (!v1::IsSyncableItemUrl(child->url())) {
      continue;
    }
    std::string id = ItemIdOf(*child);
    if (items.contains(id)) {
      displaced.push_back(child.get());
      continue;
    }
    v1::BookmarkItem item = BookmarkItemOf(model, *child, id);
    items.emplace(std::move(id), LocalBookmark{child.get(), std::move(item)});
  }
}

// ResolveBookmarkFolder(), creating folders only when `writable` is set.
const BookmarkNode* FindFolder(const BookmarkModel& model,
                               BookmarkModel* writable,
                               std::string_view folder) {
  const std::vector<std::string> segments =
      v1::SplitFolderPath(v1::CleanItemText(folder));
  const std::vector<const BookmarkNode*> roots = Roots(model);
  const BookmarkNode* parent = model.bookmark_bar_node();
  size_t next = 0;
  if (!segments.empty()) {
    std::vector<std::string> titles;
    for (const BookmarkNode* root : roots) {
      titles.push_back(root ? CleanTitle(*root) : std::string());
    }
    if (const auto root = v1::MatchBookmarkRoot(
            v1::CleanItemText(segments.front()), titles)) {
      parent = roots[static_cast<size_t>(*root)];
      next = 1;
    }
  }
  for (; parent && next < segments.size(); ++next) {
    const std::string wanted = v1::CleanItemText(segments[next]);
    const BookmarkNode* found = nullptr;
    for (const auto& child : parent->children()) {
      if (child->is_folder() && CleanTitle(*child) == wanted) {
        found = child.get();
        break;
      }
    }
    if (!found && writable && !wanted.empty()) {
      found = writable->AddFolder(parent, parent->children().size(),
                                  base::UTF8ToUTF16(wanted));
    }
    parent = found;
  }
  return parent;
}

}  // namespace

std::map<std::string, LocalBookmark> CollectBookmarks(
    const BookmarkModel& model) {
  std::map<std::string, LocalBookmark> items;
  std::vector<const BookmarkNode*> displaced;
  for (const BookmarkNode* root : Roots(model)) {
    if (root) {
      Collect(model, *root, items, displaced);
    }
  }
  for (const BookmarkNode* node : displaced) {
    std::string id = node->uuid().AsLowercaseString();
    if (!items.contains(id)) {
      v1::BookmarkItem item = BookmarkItemOf(model, *node, id);
      items.emplace(std::move(id), LocalBookmark{node, std::move(item)});
    }
  }
  return items;
}

v1::BookmarkItem BookmarkItemOf(const BookmarkModel& model,
                                const BookmarkNode& node,
                                std::string id) {
  v1::BookmarkItem item;
  item.id = std::move(id);
  item.title = CleanTitle(node);
  item.url = node.url().spec();
  item.folder = FolderPathOf(model, node.parent());
  return item;
}

bool IsInFolder(const BookmarkModel& model,
                const BookmarkNode& node,
                std::string_view folder) {
  // Duplicate folder names resolve to the first, so compare the paths too.
  return FolderPathOf(model, node.parent()) == v1::CleanItemText(folder) ||
         FindFolder(model, nullptr, folder) == node.parent();
}

const BookmarkNode* ResolveBookmarkFolder(BookmarkModel& model,
                                          std::string_view folder,
                                          bool create) {
  return FindFolder(model, create ? &model : nullptr, folder);
}

const BookmarkNode* WriteBookmark(BookmarkModel& model,
                                  const v1::BookmarkItem& item,
                                  const BookmarkNode* node) {
  const GURL url(item.url);
  if (!v1::IsSyncableItemUrl(url) || !v1::IsValidItemId(item.id)) {
    return nullptr;
  }
  const std::u16string title = base::UTF8ToUTF16(item.title);
  if (!node) {
    const BookmarkNode* parent =
        ResolveBookmarkFolder(model, item.folder, /*create=*/true);
    if (!parent) {
      return nullptr;
    }
    std::optional<base::Uuid> uuid;
    if (base::Uuid parsed = base::Uuid::ParseLowercase(item.id);
        parsed.is_valid() &&
        !model.GetNodeByUuid(
            parsed, BookmarkModel::NodeTypeForUuidLookup::kLocalOrSyncableNodes)) {
      uuid = std::move(parsed);
    }
    node = model.AddURL(parent, parent->children().size(), title, url,
                        /*meta_info=*/nullptr, /*creation_time=*/std::nullopt,
                        std::move(uuid));
  } else {
    if (CleanTitle(*node) != v1::CleanItemText(item.title)) {
      model.SetTitle(node, title, kEditSource);
    }
    if (node->url() != url) {
      model.SetURL(node, url, kEditSource);
    }
    if (!IsInFolder(model, *node, item.folder)) {
      const BookmarkNode* parent =
          ResolveBookmarkFolder(model, item.folder, /*create=*/true);
      if (parent && parent != node->parent()) {
        model.Move(node, parent, parent->children().size());
      }
    }
  }
  if (!node) {
    return nullptr;
  }
  // The node answers to the item's id from now on.
  std::string kept;
  const bool has_meta = node->GetMetaInfo(kBookmarkItemIdKey, &kept);
  if (node->uuid().AsLowercaseString() == item.id) {
    if (has_meta) {
      model.DeleteNodeMetaInfo(node, kBookmarkItemIdKey);
    }
  } else if (!has_meta || kept != item.id) {
    model.SetNodeMetaInfo(node, kBookmarkItemIdKey, item.id);
  }
  return node;
}

std::vector<std::string> ApplyRemoteBookmarks(
    BookmarkModel& model,
    const std::vector<v1::SyncedBookmark>& items,
    const std::vector<v1::ItemDelete>& deletes,
    std::set<std::string> offered,
    double local_changed_at,
    std::map<std::string, std::string>& synced) {
  std::map<std::string, LocalBookmark> local = CollectBookmarks(model);
  const auto edited_here = [&](const std::string& id, double remote_at) {
    const auto mine = local.find(id);
    if (mine == local.end() || local_changed_at <= remote_at) {
      return false;
    }
    const auto known = synced.find(id);
    return known == synced.end() ||
           known->second != v1::BookmarkDigest(mine->second.item);
  };
  const auto adopt = [&](const v1::BookmarkItem& item) -> const BookmarkNode* {
    for (auto it = local.begin(); it != local.end(); ++it) {
      const BookmarkNode* node = it->second.node;
      // A node with a remote id already is another item.
      if (offered.contains(it->first) ||
          it->first != node->uuid().AsLowercaseString() ||
          it->second.item.url != item.url ||
          !IsInFolder(model, *node, item.folder)) {
        continue;
      }
      local.erase(it);
      return node;
    }
    return nullptr;
  };

  std::vector<std::string> applied;
  model.BeginExtensiveChanges();
  for (const v1::SyncedBookmark& remote : items) {
    const v1::BookmarkItem& item = remote.item;
    if (edited_here(item.id, remote.updated_at)) {
      continue;
    }
    const auto mine = local.find(item.id);
    const BookmarkNode* node = WriteBookmark(
        model, item, mine != local.end() ? mine->second.node.get() : adopt(item));
    if (!node) {
      continue;
    }
    // The echo guard: the bookmark as it reads back now is the daemon's.
    v1::BookmarkItem written = BookmarkItemOf(model, *node, item.id);
    synced[item.id] = v1::BookmarkDigest(written);
    offered.insert(item.id);
    local.insert_or_assign(item.id, LocalBookmark{node, std::move(written)});
    applied.push_back(item.id);
  }
  for (const v1::ItemDelete& gone : deletes) {
    if (edited_here(gone.id, gone.updated_at)) {
      synced.erase(gone.id);
      continue;
    }
    synced.erase(gone.id);
    if (const auto mine = local.find(gone.id); mine != local.end()) {
      const BookmarkNode* node = mine->second.node;
      local.erase(mine);
      model.Remove(node, kEditSource, FROM_HERE);
    }
    applied.push_back(gone.id);
  }
  model.EndExtensiveChanges();
  return applied;
}

}  // namespace squishy_sync
