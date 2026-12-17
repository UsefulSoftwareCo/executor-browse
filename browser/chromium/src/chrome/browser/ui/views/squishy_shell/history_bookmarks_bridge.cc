// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/squishy_shell/history_bookmarks_bridge.h"

#include <algorithm>
#include <cmath>
#include <memory>
#include <string_view>
#include <utility>
#include <vector>

#include "base/functional/bind.h"
#include "base/strings/strcat.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/utf_string_conversions.h"
#include "chrome/browser/bookmarks/bookmark_model_factory.h"
#include "chrome/browser/bookmarks/managed_bookmark_service_factory.h"
#include "chrome/browser/favicon/favicon_service_factory.h"
#include "chrome/browser/history/history_service_factory.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/sessions/tab_restore_service_factory.h"
#include "chrome/browser/ui/browser_live_tab_context.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/views/squishy_shell/shortcut_sites.h"
#include "chrome/browser/ui/views/squishy_shell/squishy_shell_host.h"
#include "chrome/browser/ui/views/squishy_shell/tabs_bridge.h"
#include "components/bookmarks/browser/bookmark_model.h"
#include "components/bookmarks/browser/bookmark_model_load_waiter.h"
#include "components/bookmarks/browser/bookmark_node.h"
#include "components/bookmarks/browser/bookmark_utils.h"
#include "components/bookmarks/common/bookmark_metrics.h"
#include "components/bookmarks/managed/managed_bookmark_service.h"
#include "components/favicon/core/favicon_service.h"
#include "components/favicon_base/favicon_types.h"
#include "components/history/core/browser/history_database.h"
#include "components/history/core/browser/history_db_task.h"
#include "components/history/core/browser/history_service.h"
#include "components/history/core/browser/history_types.h"
#include "components/keyed_service/core/service_access_type.h"
#include "components/sessions/content/content_live_tab.h"
#include "components/sessions/core/tab_restore_service.h"
#include "components/sessions/core/tab_restore_types.h"
#include "components/tabs/public/tab_interface.h"
#include "content/public/browser/web_contents.h"
#include "ui/base/window_open_disposition.h"
#include "url/url_constants.h"

namespace squishy_shell {

namespace {

base::DictValue HistoryItem(const history::URLRow& page, base::Time visit) {
  return base::DictValue()
      .Set("url", page.url().spec())
      .Set("title", base::UTF16ToUTF8(page.title()))
      .Set("lastVisitTime", JsTime(visit))
      .Set("visitCount", page.visit_count())
      .Set("typedCount", page.typed_count());
}

// Imported URLs have visit counts but no TopSites segment. Ask the history
// database for a bounded, frequency-ordered candidate set across all dates,
// then send only the winning shortcuts to the renderer.
class ShortcutQuery final : public history::HistoryDBTask {
 public:
  ShortcutQuery(size_t limit, RpcCallback callback)
      : limit_(limit), callback_(std::move(callback)) {}

  bool RunOnDBThread(history::HistoryBackend*,
                     history::HistoryDatabase* db) override {
    if (db) {
      history::URLRows pages;
      db->AutocompleteForPrefix("http", 4096, /*typed_only=*/false, &pages);
      for (const auto& page : RankShortcutSites(std::move(pages), limit_)) {
        items_.Append(
            HistoryItem(page, page.last_visit()).Set("profileIcons", true));
      }
    }
    return true;
  }

  void DoneRunOnMainThread() override {
    std::move(callback_).Run(Ok(std::move(items_)));
  }

 private:
  const size_t limit_;
  RpcCallback callback_;
  base::ListValue items_;
};

base::DictValue BookmarkToDict(const bookmarks::BookmarkNode* node,
                               bool recursive) {
  base::DictValue dict;
  dict.Set("id", base::NumberToString(node->id()));
  dict.Set("title", base::UTF16ToUTF8(node->GetTitle()));
  dict.Set("dateAdded", JsTime(node->date_added()));
  if (node->is_url()) {
    dict.Set("url", node->url().spec());
    if (node->url().SchemeIsHTTPOrHTTPS()) {
      dict.Set("profileIcons", true);
    }
    return dict;
  }
  if (recursive) {
    base::ListValue children;
    for (const auto& child : node->children()) {
      children.Append(BookmarkToDict(child.get(), true));
    }
    dict.Set("children", std::move(children));
  }
  return dict;
}

// The node with the numeric id `id`, if the model has one.
const bookmarks::BookmarkNode* FindBookmark(bookmarks::BookmarkModel* model,
                                            const std::string& id) {
  int64_t number = 0;
  return base::StringToInt64(id, &number)
             ? bookmarks::GetBookmarkNodeByID(model, number)
             : nullptr;
}

base::DictValue TabEntryToDict(const sessions::tab_restore::Tab& tab) {
  base::DictValue dict;
  dict.Set("sessionId", base::NumberToString(tab.id.id()));
  dict.Set("kind", "tab");
  if (!tab.navigations.empty()) {
    const sessions::SerializedNavigationEntry& entry =
        tab.navigations[tab.normalized_navigation_index()];
    dict.Set("url", entry.virtual_url().spec());
    dict.Set("title", base::UTF16ToUTF8(entry.title()));
  }
  dict.Set("closedAt", JsTime(tab.timestamp));
  return dict;
}

}  // namespace

HistoryBookmarksBridge::HistoryBookmarksBridge(SquishyShellHost& host)
    : host_(host) {}

HistoryBookmarksBridge::~HistoryBookmarksBridge() = default;

void HistoryBookmarksBridge::RegisterMethods(MethodTable& methods) {
  auto add = [&](const char* name, auto handler) {
    methods.Add(name, base::BindRepeating(handler, weak_factory_.GetWeakPtr()));
  };
  add("history.search", &HistoryBookmarksBridge::HistorySearch);
  add("history.deleteUrl", &HistoryBookmarksBridge::HistoryDeleteUrl);
  add("bookmarks.tree", &HistoryBookmarksBridge::BookmarksTree);
  add("bookmarks.favicon", &HistoryBookmarksBridge::BookmarkFavicon);
  add("bookmarks.create", &HistoryBookmarksBridge::BookmarksCreate);
  add("bookmarks.update", &HistoryBookmarksBridge::BookmarksUpdate);
  add("bookmarks.remove", &HistoryBookmarksBridge::BookmarksRemove);
  add("bookmarks.move", &HistoryBookmarksBridge::BookmarksMove);
  add("sessions.recentlyClosed", &HistoryBookmarksBridge::RecentlyClosed);
  add("sessions.restore", &HistoryBookmarksBridge::Restore);
}

void HistoryBookmarksBridge::HistorySearch(const base::DictValue& params,
                                           RpcCallback callback) {
  const bool shortcuts = params.FindBool("topSites").value_or(false) &&
                         OptString(params, "query").value_or("").empty();
  if (shortcuts && host_->profile()->IsOffTheRecord()) {
    std::move(callback).Run(Ok(base::ListValue()));
    return;
  }
  history::HistoryService* history = HistoryServiceFactory::GetForProfile(
      host_->profile(), ServiceAccessType::EXPLICIT_ACCESS);
  if (!history) {
    std::move(callback).Run(Error("History is not available"));
    return;
  }
  history::QueryOptions options;
  options.max_count =
      std::clamp(params.FindInt("limit").value_or(100), 1, 1000);
  if (shortcuts) {
    history->ScheduleDBTask(
        FROM_HERE,
        std::make_unique<ShortcutQuery>(std::min(8, options.max_count),
                                        std::move(callback)),
        &tracker_);
    return;
  }
  options.duplicate_policy = history::QueryOptions::REMOVE_ALL_DUPLICATES;
  history->QueryHistory(
      base::UTF8ToUTF16(OptString(params, "query").value_or("")), options,
      base::BindOnce(
          [](RpcCallback callback, history::QueryResults results) {
            base::ListValue items;
            for (const history::URLResult& result : results) {
              items.Append(HistoryItem(result, result.visit_time()));
            }
            std::move(callback).Run(Ok(std::move(items)));
          },
          std::move(callback)),
      &tracker_);
}

void HistoryBookmarksBridge::BookmarkFavicon(const base::DictValue& params,
                                             RpcCallback callback) {
  GURL url(OptString(params, "url").value_or(""));
  if (host_->profile()->IsOffTheRecord() || !url.is_valid() ||
      !url.SchemeIsHTTPOrHTTPS() || url.has_username() || url.has_password()) {
    std::move(callback).Run(Ok());
    return;
  }
  auto* favicons = FaviconServiceFactory::GetForProfile(
      host_->profile(), ServiceAccessType::EXPLICIT_ACCESS);
  if (!favicons) {
    std::move(callback).Run(Ok());
    return;
  }
  favicons->GetRawFaviconForPageURL(
      url, {favicon_base::IconType::kFavicon}, 32, /*fallback_to_host=*/true,
      base::BindOnce(
          [](RpcCallback callback,
             const favicon_base::FaviconRawBitmapResult& result) {
            if (!result.is_valid() || result.bitmap_data->size() > 64 * 1024) {
              std::move(callback).Run(Ok());
              return;
            }
            std::move(callback).Run(
                Ok(base::Value(DataUrl("image/png", *result.bitmap_data))));
          },
          std::move(callback)),
      &tracker_);
}

void HistoryBookmarksBridge::HistoryDeleteUrl(const base::DictValue& params,
                                              RpcCallback callback) {
  ASSIGN_OR_RETURN(std::string url, ReqString(params, "url"),
                   [&](std::string error) {
                     std::move(callback).Run(Error(std::move(error)));
                   });
  history::HistoryService* history = HistoryServiceFactory::GetForProfile(
      host_->profile(), ServiceAccessType::EXPLICIT_ACCESS);
  if (!history) {
    std::move(callback).Run(Error("History is not available"));
    return;
  }
  history->DeleteURLs({GURL(url)});
  std::move(callback).Run(Ok());
}

void HistoryBookmarksBridge::BookmarksTree(const base::DictValue& params,
                                           RpcCallback callback) {
  bookmarks::BookmarkModel* model =
      BookmarkModelFactory::GetForBrowserContext(host_->profile());
  if (!model) {
    std::move(callback).Run(Error("Bookmarks are not available"));
    return;
  }
  if (!model->loaded()) {
    bookmarks::ScheduleCallbackOnBookmarkModelLoad(
        *model, base::BindOnce(&HistoryBookmarksBridge::BookmarksTree,
                               weak_factory_.GetWeakPtr(), base::DictValue(),
                               std::move(callback)));
    return;
  }
  base::ListValue roots;
  roots.Append(BookmarkToDict(model->bookmark_bar_node(), true));
  roots.Append(BookmarkToDict(model->other_node(), true));
  roots.Append(BookmarkToDict(model->mobile_node(), true));
  std::move(callback).Run(Ok(std::move(roots)));
}

void HistoryBookmarksBridge::BookmarksCreate(const base::DictValue& params,
                                             RpcCallback callback) {
  bookmarks::BookmarkModel* model =
      BookmarkModelFactory::GetForBrowserContext(host_->profile());
  if (!model || !model->loaded()) {
    std::move(callback).Run(Error("Bookmarks are not loaded yet"));
    return;
  }
  const bookmarks::BookmarkNode* parent = model->bookmark_bar_node();
  if (const std::string* parent_id = params.FindString("parentId")) {
    int64_t id = 0;
    parent = base::StringToInt64(*parent_id, &id)
                 ? bookmarks::GetBookmarkNodeByID(model, id)
                 : nullptr;
    if (!parent || !parent->is_folder()) {
      std::move(callback).Run(Error("No bookmark folder " + *parent_id));
      return;
    }
  }
  const std::u16string title =
      base::UTF8ToUTF16(OptString(params, "title").value_or(""));
  const bookmarks::BookmarkNode* node = nullptr;
  if (const std::string* url = params.FindString("url")) {
    GURL gurl(*url);
    if (gurl.SchemeIs(url::kJavaScriptScheme)) {
      std::move(callback).Run(Error(kJavaScriptUrlError));
      return;
    }
    if (!gurl.is_valid()) {
      std::move(callback).Run(Error("Invalid url"));
      return;
    }
    node = model->AddNewURL(parent, parent->children().size(), title, gurl);
  } else {
    node = model->AddFolder(parent, parent->children().size(), title);
  }
  if (!node) {
    std::move(callback).Run(Error("The bookmark could not be created"));
    return;
  }
  std::move(callback).Run(Ok(BookmarkToDict(node, false)));
}

void HistoryBookmarksBridge::BookmarksUpdate(const base::DictValue& params,
                                             RpcCallback callback) {
  auto fail = [&](std::string error) {
    std::move(callback).Run(Error(std::move(error)));
  };
  ASSIGN_OR_RETURN(std::string id, ReqString(params, "id"), fail);
  for (std::string_view key : {"title", "url", "parentId"}) {
    const base::Value* value = params.Find(key);
    if (value && !value->is_string()) {
      fail(base::StrCat({key, " must be a string"}));
      return;
    }
  }
  const base::Value* index = params.Find("index");
  if (index && (!index->is_int() || index->GetInt() < 0)) {
    fail("index must be a non-negative integer");
    return;
  }
  bookmarks::BookmarkModel* model =
      BookmarkModelFactory::GetForBrowserContext(host_->profile());
  if (!model || !model->loaded()) {
    fail("Bookmarks are not loaded yet");
    return;
  }
  // Managed bookmarks are the policy's, and the permanent folders the
  // model's: neither is the shell's to change.
  bookmarks::ManagedBookmarkService* managed =
      ManagedBookmarkServiceFactory::GetForProfile(host_->profile());
  auto editable = [&](const bookmarks::BookmarkNode* node) {
    return node && !model->is_permanent_node(node) &&
           !(managed && managed->IsNodeManaged(node));
  };
  const bookmarks::BookmarkNode* node = FindBookmark(model, id);
  if (!editable(node)) {
    fail("No editable bookmark " + id);
    return;
  }

  GURL url;
  if (const std::string* spec = params.FindString("url")) {
    if (!node->is_url()) {
      fail("Bookmark " + id + " is a folder, which has no url");
      return;
    }
    url = GURL(*spec);
    if (url.SchemeIs(url::kJavaScriptScheme)) {
      fail(kJavaScriptUrlError);
      return;
    }
    if (!url.is_valid()) {
      fail("Invalid url");
      return;
    }
  }

  // parentId moves the node, to `index` or the end; index alone reorders it
  // in its folder. As in BookmarkModel::Move(), `index` counts the folder's
  // children before the move.
  const bookmarks::BookmarkNode* parent = node->parent();
  if (const std::string* parent_id = params.FindString("parentId")) {
    parent = FindBookmark(model, *parent_id);
    if (!parent || !parent->is_folder() || model->is_root_node(parent) ||
        (managed && managed->IsNodeManaged(parent))) {
      fail("No bookmark folder " + *parent_id);
      return;
    }
    if (parent->HasAncestor(node)) {
      fail("A bookmark folder cannot move into itself");
      return;
    }
  }
  const bool move = index || params.FindString("parentId");
  const size_t position =
      index ? static_cast<size_t>(index->GetInt()) : parent->children().size();
  if (move && position > parent->children().size()) {
    fail("index is out of range");
    return;
  }

  if (const std::string* title = params.FindString("title")) {
    model->SetTitle(node, base::UTF8ToUTF16(*title),
                    bookmarks::metrics::BookmarkEditSource::kUser);
  }
  if (url.is_valid()) {
    model->SetURL(node, url, bookmarks::metrics::BookmarkEditSource::kUser);
  }
  if (move) {
    model->Move(node, parent, position);
  }
  base::DictValue result = BookmarkToDict(node, false);
  result.Set("parentId", base::NumberToString(node->parent()->id()));
  std::move(callback).Run(Ok(std::move(result)));
}

void HistoryBookmarksBridge::BookmarksRemove(const base::DictValue& params,
                                             RpcCallback callback) {
  ASSIGN_OR_RETURN(std::string id_string, ReqString(params, "id"),
                   [&](std::string error) {
                     std::move(callback).Run(Error(std::move(error)));
                   });
  bookmarks::BookmarkModel* model =
      BookmarkModelFactory::GetForBrowserContext(host_->profile());
  int64_t id = 0;
  const bookmarks::BookmarkNode* node =
      model && model->loaded() && base::StringToInt64(id_string, &id)
          ? bookmarks::GetBookmarkNodeByID(model, id)
          : nullptr;
  if (!node || model->is_permanent_node(node)) {
    std::move(callback).Run(Error("No removable bookmark " + id_string));
    return;
  }
  model->Remove(node, bookmarks::metrics::BookmarkEditSource::kUser, FROM_HERE);
  std::move(callback).Run(Ok());
}

void HistoryBookmarksBridge::BookmarksMove(const base::DictValue& params,
                                           RpcCallback callback) {
  auto fail = [&](std::string error) {
    std::move(callback).Run(Error(std::move(error)));
  };
  ASSIGN_OR_RETURN(std::string id, ReqString(params, "id"), fail);
  ASSIGN_OR_RETURN(std::string parent_id, ReqString(params, "parentId"), fail);
  const base::Value* index = params.Find("index");
  if (index && (!(index->is_int() || index->is_double()) ||
                !std::isfinite(index->GetIfDouble().value_or(0)))) {
    fail("index must be a number");
    return;
  }
  bookmarks::BookmarkModel* model =
      BookmarkModelFactory::GetForBrowserContext(host_->profile());
  if (!model || !model->loaded()) {
    fail("Bookmarks are not loaded yet");
    return;
  }
  bookmarks::ManagedBookmarkService* managed =
      ManagedBookmarkServiceFactory::GetForProfile(host_->profile());
  // The root, the permanent folders (bookmark bar, other, mobile) and the
  // policy's managed bookmarks stay where they are.
  const bookmarks::BookmarkNode* node = FindBookmark(model, id);
  if (!node || node->is_root() || model->is_permanent_node(node) ||
      (managed && managed->IsNodeManaged(node))) {
    fail("No movable bookmark " + id);
    return;
  }
  const bookmarks::BookmarkNode* parent = FindBookmark(model, parent_id);
  if (!parent || !parent->is_folder() || parent->is_root() ||
      (managed && managed->IsNodeManaged(parent))) {
    fail("No bookmark folder " + parent_id);
    return;
  }
  if (parent->HasAncestor(node)) {
    fail("A bookmark folder cannot move into itself");
    return;
  }
  // A drop position, clamped to the folder (the end without one). As in
  // BookmarkModel::Move(), it counts the folder's children before the move.
  const size_t count = parent->children().size();
  size_t position = count;
  if (index) {
    position = static_cast<size_t>(std::clamp(
        index->GetIfDouble().value_or(0), 0.0, static_cast<double>(count)));
  }
  model->Move(node, parent, position);
  base::DictValue result = BookmarkToDict(node, false);
  result.Set("ok", true);
  result.Set("parentId", base::NumberToString(node->parent()->id()));
  result.Set("index", static_cast<int>(*node->parent()->GetIndexOf(node)));
  std::move(callback).Run(Ok(std::move(result)));
}

void HistoryBookmarksBridge::RecentlyClosed(const base::DictValue& params,
                                            RpcCallback callback) {
  sessions::TabRestoreService* service =
      TabRestoreServiceFactory::GetForProfile(host_->profile());
  if (!service) {
    std::move(callback).Run(Error("Recently closed is not available"));
    return;
  }
  service->LoadTabsFromLastSession();
  const size_t limit = static_cast<size_t>(
      std::clamp(params.FindInt("limit").value_or(25), 1, 100));
  base::ListValue list;
  for (const auto& entry : service->entries()) {
    if (list.size() >= limit) {
      break;
    }
    switch (entry->type) {
      case sessions::tab_restore::Type::TAB:
        list.Append(TabEntryToDict(
            static_cast<const sessions::tab_restore::Tab&>(*entry)));
        break;
      case sessions::tab_restore::Type::WINDOW: {
        const auto& window =
            static_cast<const sessions::tab_restore::Window&>(*entry);
        base::DictValue dict;
        dict.Set("sessionId", base::NumberToString(window.id.id()));
        dict.Set("kind", "window");
        dict.Set("tabCount", static_cast<int>(window.tabs.size()));
        if (!window.tabs.empty()) {
          base::DictValue first = TabEntryToDict(*window.tabs.front());
          if (const std::string* url = first.FindString("url")) {
            dict.Set("url", *url);
          }
          if (const std::string* title = first.FindString("title")) {
            dict.Set("title", *title);
          }
        }
        dict.Set("closedAt", JsTime(window.timestamp));
        list.Append(std::move(dict));
        break;
      }
      case sessions::tab_restore::Type::SPLIT: {
        const auto& split =
            static_cast<const sessions::tab_restore::Split&>(*entry);
        base::DictValue dict;
        dict.Set("sessionId", base::NumberToString(split.id.id()));
        dict.Set("kind", "split");
        dict.Set("tabCount", static_cast<int>(split.tabs.size()));
        if (!split.tabs.empty()) {
          base::DictValue first = TabEntryToDict(*split.tabs.front());
          if (const std::string* url = first.FindString("url")) {
            dict.Set("url", *url);
          }
          if (const std::string* title = first.FindString("title")) {
            dict.Set("title", *title);
          }
        }
        dict.Set("closedAt", JsTime(split.timestamp));
        list.Append(std::move(dict));
        break;
      }
      case sessions::tab_restore::Type::GROUP: {
        const auto& group =
            static_cast<const sessions::tab_restore::Group&>(*entry);
        base::DictValue dict;
        dict.Set("sessionId", base::NumberToString(group.id.id()));
        dict.Set("kind", "group");
        dict.Set("tabCount", static_cast<int>(group.tabs.size()));
        dict.Set("title", base::UTF16ToUTF8(group.visual_data.title()));
        dict.Set("closedAt", JsTime(group.timestamp));
        list.Append(std::move(dict));
        break;
      }
    }
  }
  std::move(callback).Run(Ok(std::move(list)));
}

void HistoryBookmarksBridge::Restore(const base::DictValue& params,
                                     RpcCallback callback) {
  sessions::TabRestoreService* service =
      TabRestoreServiceFactory::GetForProfile(host_->profile());
  BrowserLiveTabContext* context =
      BrowserLiveTabContext::From(host_->browser());
  if (!service || !context) {
    std::move(callback).Run(Error("Recently closed is not available"));
    return;
  }
  std::vector<sessions::LiveTab*> restored;
  if (const std::string* session_id = params.FindString("sessionId")) {
    int id = 0;
    if (!base::StringToInt(*session_id, &id)) {
      std::move(callback).Run(Error("sessionId must be a session id string"));
      return;
    }
    std::optional<std::vector<sessions::LiveTab*>> tabs =
        service->RestoreEntryById(context, SessionID::FromSerializedValue(id),
                                  WindowOpenDisposition::NEW_FOREGROUND_TAB);
    if (!tabs) {
      std::move(callback).Run(Error("No recently closed entry " + *session_id));
      return;
    }
    restored = std::move(*tabs);
  } else {
    restored = service->RestoreMostRecentEntry(context);
  }
  for (sessions::LiveTab* live_tab : restored) {
    content::WebContents* contents =
        &static_cast<sessions::ContentLiveTab*>(live_tab)->GetWebContents();
    if (tabs::TabInterface* tab =
            contents ? tabs::TabInterface::MaybeGetFromContents(contents)
                     : nullptr) {
      std::move(callback).Run(Ok(host_->tabs().Snapshot(tab)));
      return;
    }
  }
  std::move(callback).Run(Error("Nothing was restored"));
}

}  // namespace squishy_shell
