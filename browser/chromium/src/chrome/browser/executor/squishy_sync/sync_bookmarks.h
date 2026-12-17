// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_EXECUTOR_SQUISHY_SYNC_SYNC_BOOKMARKS_H_
#define CHROME_BROWSER_EXECUTOR_SQUISHY_SYNC_SYNC_BOOKMARKS_H_

#include <map>
#include <set>
#include <string>
#include <string_view>
#include <vector>

#include "base/memory/raw_ptr.h"
#include "chrome/browser/executor/squishy_sync/protocol.h"

namespace bookmarks {
class BookmarkModel;
class BookmarkNode;
}  // namespace bookmarks

namespace squishy_sync {

// Bookmarks sync as items (protocol.h BookmarkItem): every http(s) URL
// bookmark under the local bookmark bar, "other" and mobile folders is one
// item; folders are only the `folder` path of their bookmarks, as in
// extension/items.js. Account-storage folders are not synced.
//
// An item's id is its node's UUID, or, for a node created for or matched to
// another device's item, that item's id, kept in the node's meta info under
// kBookmarkItemIdKey. The id moves with the node and survives restarts in
// the Bookmarks file, so an item is never created twice.
inline constexpr char kBookmarkItemIdKey[] = "squishy_item_id";

struct LocalBookmark {
  raw_ptr<const bookmarks::BookmarkNode> node;
  v1::BookmarkItem item;
};

// The syncable bookmarks of a loaded `model` by item id. When two nodes claim
// one remote id (a copy keeps the meta info), the first in tree order keeps
// it and the other is its own UUID's item.
std::map<std::string, LocalBookmark> CollectBookmarks(
    const bookmarks::BookmarkModel& model);

// The item `node` holds now under `id`.
v1::BookmarkItem BookmarkItemOf(const bookmarks::BookmarkModel& model,
                                const bookmarks::BookmarkNode& node,
                                std::string id);

// Whether `node`, a bookmark, is in the folder `folder` names.
bool IsInFolder(const bookmarks::BookmarkModel& model,
                const bookmarks::BookmarkNode& node,
                std::string_view folder);

// The folder `folder` names: its first segment is a permanent folder
// (v1::MatchBookmarkRoot()), else the path is in the bookmark bar, as
// items.js resolves it; an empty path is the bookmark bar. Missing folders
// are created when `create`, else the result is null.
const bookmarks::BookmarkNode* ResolveBookmarkFolder(
    bookmarks::BookmarkModel& model,
    std::string_view folder,
    bool create);

// Writes another device's `item` to `node` (its title, URL and folder), or,
// when `node` is null, creates it at the end of its folder. A new node takes
// the item id as its UUID when it is a free UUID, else keeps the id in its
// meta info. Returns the node, or null if `item` cannot be stored.
const bookmarks::BookmarkNode* WriteBookmark(
    bookmarks::BookmarkModel& model,
    const v1::BookmarkItem& item,
    const bookmarks::BookmarkNode* node);

// Applies another device's bookmark changes (a BookmarksSync page) to
// `model` as one batch of changes, and records each written or removed item
// in `synced` (item id -> v1::BookmarkDigest()) as what the daemon has, so it
// is not sent back.
//
//  - An item is found by its id. Else a local bookmark at the same URL in the
//    same folder that the daemon never had from this browser (its id is not
//    in `offered`) is that item: it takes the remote id rather than being
//    added twice. Else the item is added.
//  - A local edit made after the remote write (`local_changed_at` is newer
//    than the item's or deletion's HLC) wins and is kept, to be sent next; a
//    remote deletion it outranks leaves `synced` without the item, so it is
//    sent again as new.
//
// Returns the ids whose remote version now holds here.
std::vector<std::string> ApplyRemoteBookmarks(
    bookmarks::BookmarkModel& model,
    const std::vector<v1::SyncedBookmark>& items,
    const std::vector<v1::ItemDelete>& deletes,
    std::set<std::string> offered,
    double local_changed_at,
    std::map<std::string, std::string>& synced);

}  // namespace squishy_sync

#endif  // CHROME_BROWSER_EXECUTOR_SQUISHY_SYNC_SYNC_BOOKMARKS_H_
