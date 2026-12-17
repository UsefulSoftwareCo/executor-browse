// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/squishy_shell/import_other.h"

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <map>
#include <string>
#include <utility>
#include <vector>

#include "base/json/json_reader.h"
#include "base/strings/strcat.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_util.h"
#include "base/values.h"
#include "build/build_config.h"
#include "chrome/browser/ui/views/squishy_shell/import_cookies.h"
#include "chrome/browser/ui/views/squishy_shell/import_sources.h"
#include "chrome/browser/ui/views/squishy_shell/import_sql.h"
#include "third_party/sqlite/sqlite3.h"

#if BUILDFLAG(IS_MAC)
#include <CoreFoundation/CoreFoundation.h>

#include "base/apple/foundation_util.h"
#include "base/apple/scoped_cftyperef.h"
#include "base/strings/sys_string_conversions.h"
#endif

namespace squishy_shell {
namespace {

constexpr size_t kBookmarkBudget = 64 << 20;
constexpr size_t kMaxDepth = 64;
constexpr size_t kMaxAddresses = 1000;
constexpr char kReadError[] =
    "Couldn't read this data. Check file access and retry.";

struct FirefoxNode {
  int64_t id;
  bool folder;
  std::string title;
  GURL url;
};

using FirefoxFolders = std::map<int64_t, std::vector<FirefoxNode>>;

bool AddFirefoxChildren(FirefoxFolders& folders,
                        int64_t parent,
                        bool other,
                        size_t depth,
                        std::vector<ImportBookmark>& output) {
  auto nodes = folders.extract(parent);
  if (nodes.empty()) {
    return true;
  }
  if (depth > kMaxDepth) {
    return false;
  }
  for (auto& node : nodes.mapped()) {
    ImportBookmark item;
    item.title = std::move(node.title);
    item.other = other;
    if (node.folder) {
      if (!AddFirefoxChildren(folders, node.id, false, depth + 1,
                              item.children)) {
        return false;
      }
    } else {
      item.url = std::move(node.url);
    }
    output.push_back(std::move(item));
  }
  return true;
}

bool FirefoxBookmarks(const base::FilePath& dir,
                      std::vector<ImportBookmark>& output,
                      int& omitted) {
  FirefoxFolders folders;
  std::map<std::string, int64_t> roots;
  size_t budget = kBookmarkBudget;
  size_t count = 0;
  constexpr char kQuery[] =
      "SELECT b.id, b.parent, b.type, b.guid, COALESCE(b.title, p.title), "
      "p.url "
      "FROM moz_bookmarks b LEFT JOIN moz_places p ON p.id=b.fk "
      "WHERE b.type IN (1,2) AND b.parent NOT IN ("
      "SELECT t.id FROM moz_bookmarks t WHERE t.guid='tags________' "
      "UNION SELECT f.id FROM moz_bookmarks f "
      "JOIN moz_bookmarks t ON f.parent=t.id WHERE t.guid='tags________') "
      "ORDER BY b.position, b.id";
  const bool success = ReadImportRows(
      dir.AppendASCII("places.sqlite"), kQuery, [&](sqlite3_stmt* row) {
        const int64_t id = sqlite3_column_int64(row, 0);
        const bool folder = sqlite3_column_int(row, 2) == 2;
        if (folder) {
          const auto guid = SqlText(row, 3);
          if (guid == "toolbar_____" || guid == "menu________" ||
              guid == "unfiled_____" || guid == "mobile______") {
            roots.emplace(guid, id);
            return true;
          }
        }
        GURL url;
        if (!folder) {
          url = GURL(SqlText(row, 5));
          if (!IsImportBookmarkUrl(url)) {
            return true;
          }
        }
        auto title = SqlText(row, 4);
        if (title.empty()) {
          title = folder ? "Untitled folder" : url.spec();
        }
        const auto bytes = title.size() + url.spec().size();
        // Folders never count toward the limit, so a kept bookmark is never
        // orphaned by a dropped parent.
        if ((!folder && ++count > kImportMaxBookmarks) || bytes > budget) {
          omitted += !folder;
          return true;
        }
        budget -= bytes;
        folders[sqlite3_column_int64(row, 1)].push_back(
            {id, folder, std::move(title), std::move(url)});
        return true;
      });
  if (!success || roots.empty()) {
    return false;
  }
  // Start at Firefox's permanent roots, ignoring tags, separators and queries.
  for (const auto* guid :
       {"toolbar_____", "menu________", "unfiled_____", "mobile______"}) {
    const auto root = roots.find(guid);
    if (root == roots.end()) {
      continue;
    }
    if (root->first == "mobile______" && folders.contains(root->second)) {
      ImportBookmark mobile;
      mobile.title = "Mobile bookmarks";
      mobile.other = true;
      if (!AddFirefoxChildren(folders, root->second, false, 0,
                              mobile.children)) {
        return false;
      }
      output.push_back(std::move(mobile));
    } else if (!AddFirefoxChildren(folders, root->second,
                                   root->first != "toolbar_____", 0, output)) {
      return false;
    }
  }
  return true;
}

#if BUILDFLAG(IS_MAC)
std::string PlistString(CFDictionaryRef node, CFStringRef key) {
  auto value =
      base::apple::CFCast<CFStringRef>(CFDictionaryGetValue(node, key));
  if (!value || CFStringGetLength(value) > 8192) {
    return {};
  }
  auto text = base::SysCFStringRefToUTF8(value);
  return text.contains('\0') ? std::string() : text;
}

bool SafariChildren(CFArrayRef children,
                    size_t depth,
                    size_t& remaining,
                    int& omitted,
                    bool other,
                    std::vector<ImportBookmark>& output) {
  if (depth > kMaxDepth) {
    return false;
  }
  for (CFIndex i = 0; i < CFArrayGetCount(children); ++i) {
    auto node = base::apple::CFCast<CFDictionaryRef>(
        CFArrayGetValueAtIndex(children, i));
    if (!node) {
      continue;
    }
    if (remaining == 0) {
      omitted +=
          PlistString(node, CFSTR("WebBookmarkType")) == "WebBookmarkTypeLeaf";
      continue;
    }
    --remaining;
    const auto type = PlistString(node, CFSTR("WebBookmarkType"));
    ImportBookmark item;
    item.other = other;
    if (type == "WebBookmarkTypeList") {
      item.title = PlistString(node, CFSTR("Title"));
      auto nested = base::apple::CFCast<CFArrayRef>(
          CFDictionaryGetValue(node, CFSTR("Children")));
      const bool root = depth == 0 && (item.title == "BookmarksBar" ||
                                       item.title == "BookmarksMenu");
      if (nested && !SafariChildren(nested, depth + 1, remaining, omitted,
                                    root && item.title == "BookmarksMenu",
                                    root ? output : item.children)) {
        return false;
      }
      if (root) {
        continue;
      }
      if (item.title.empty()) {
        item.title = "Untitled folder";
      } else if (item.title == "com.apple.ReadingList") {
        item.title = "Reading List";
      }
    } else if (type == "WebBookmarkTypeLeaf") {
      item.url = GURL(PlistString(node, CFSTR("URLString")));
      if (!IsImportBookmarkUrl(item.url)) {
        continue;
      }
      if (auto uri = base::apple::CFCast<CFDictionaryRef>(
              CFDictionaryGetValue(node, CFSTR("URIDictionary")))) {
        item.title = PlistString(uri, CFSTR("title"));
      }
      if (item.title.empty()) {
        item.title = item.url.spec();
      }
    } else {
      continue;
    }
    output.push_back(std::move(item));
  }
  return true;
}
#endif

bool SafariBookmarks(const base::FilePath& dir,
                     std::vector<ImportBookmark>& output,
                     int& omitted) {
#if BUILDFLAG(IS_MAC)
  const auto path = dir.AppendASCII("Bookmarks.plist");
  const auto bytes = ReadImportFile(path, kBookmarkBudget);
  if (bytes.empty()) {
    return false;
  }
  base::apple::ScopedCFTypeRef<CFDataRef> data(CFDataCreate(
      nullptr, reinterpret_cast<const UInt8*>(bytes.data()), bytes.size()));
  if (!data) {
    return false;
  }
  base::apple::ScopedCFTypeRef<CFPropertyListRef> plist(
      CFPropertyListCreateWithData(nullptr, data.get(),
                                   kCFPropertyListImmutable, nullptr, nullptr));
  auto root = base::apple::CFCast<CFDictionaryRef>(plist.get());
  if (!root) {
    return false;
  }
  auto children = base::apple::CFCast<CFArrayRef>(
      CFDictionaryGetValue(root, CFSTR("Children")));
  size_t remaining = kImportMaxBookmarks;
  return children &&
         SafariChildren(children, 0, remaining, omitted, true, output);
#else
  return false;
#endif
}

bool ReadHistory(const base::FilePath& dir,
                 bool safari,
                 std::vector<ImportVisit>& output,
                 int& omitted) {
  constexpr char kFirefoxFilter[] =
      "visit_count > 0 AND hidden=0 AND last_visit_date > 0";
  const auto firefox = base::StrCat(
      {"SELECT url, title, visit_count, typed, last_visit_date FROM moz_places "
       "WHERE ",
       kFirefoxFilter, " ORDER BY last_visit_date DESC LIMIT ",
       base::NumberToString(kImportMaxHistory)});
  // SQLite reports title from the visit with the maximum timestamp.
  const auto safari_query = base::StrCat(
      {"SELECT i.url, v.title, i.visit_count, 0, MAX(v.visit_time) "
       "FROM history_items i JOIN history_visits v ON v.history_item=i.id "
       "WHERE i.visit_count > 0 GROUP BY i.id "
       "ORDER BY MAX(v.visit_time) DESC LIMIT ",
       base::NumberToString(kImportMaxHistory)});
  auto db = ImportDatabase::Open(
      dir.AppendASCII(safari ? "History.db" : "places.sqlite"));
  if (!db) {
    return false;
  }
  size_t budget = 256 << 20;
  size_t rows = 0;
  const auto now = base::Time::Now();
  const bool read = db->Read(
      (safari ? safari_query : firefox).c_str(), [&](sqlite3_stmt* row) {
        ++rows;
        GURL url(SqlText(row, 0));
        if (!IsImportUrl(url)) {
          return true;
        }
        auto title = SqlText(row, 1);
        const size_t bytes = url.spec().size() + title.size();
        if (bytes > budget) {
          ++omitted;
          return true;
        }
        const double seconds = sqlite3_column_double(row, 4);
        if (sqlite3_column_type(row, 4) == SQLITE_NULL ||
            !std::isfinite(seconds)) {
          return true;
        }
        // Safari stores seconds since 2001, Firefox microseconds since 1970.
        const base::Time visited =
            safari ? base::Time::FromSecondsSinceUnixEpoch(seconds + 978307200)
                   : base::Time::UnixEpoch() +
                         base::Microseconds(sqlite3_column_int64(row, 4));
        if (visited < base::Time::UnixEpoch() || visited > now) {
          return true;
        }
        budget -= bytes;
        const int count = std::max(1, sqlite3_column_int(row, 2));
        output.push_back({std::move(url), std::move(title), visited, count,
                          std::clamp(sqlite3_column_int(row, 3), 0, count)});
        return true;
      });
  if (!read) {
    return false;
  }
  if (rows >= kImportMaxHistory) {
    const auto total = db->ReadInt(
        safari ? "SELECT COUNT(*) FROM history_items WHERE visit_count > 0"
               : base::StrCat(
                     {"SELECT COUNT(*) FROM moz_places WHERE ", kFirefoxFilter})
                     .c_str());
    if (total && static_cast<size_t>(*total) > rows) {
      omitted += static_cast<int>(*total - static_cast<int64_t>(rows));
    }
  }
  return true;
}

bool FirefoxAddresses(const base::FilePath& dir,
                      std::vector<ImportAddress>& output,
                      int& omitted) {
  const auto path = dir.AppendASCII("autofill-profiles.json");
  auto doc = base::JSONReader::ReadDict(ReadImportFile(path, 4 << 20),
                                        base::JSON_PARSE_RFC);
  const auto* addresses = doc ? doc->FindList("addresses") : nullptr;
  if (!addresses) {
    return false;
  }
  for (const auto& entry : *addresses) {
    const auto* fields = entry.GetIfDict();
    if (!fields || fields->FindBool("deleted").value_or(false)) {
      continue;
    }
    const auto field = [&](const char* key) {
      const auto* value = fields->FindString(key);
      return value && value->size() <= 8192 && !value->contains('\0')
                 ? *value
                 : std::string();
    };
    ImportAddress address;
    address.name = field("name");
    if (address.name.empty()) {
      address.name = base::CollapseWhitespaceASCII(
          field("given-name") + " " + field("additional-name") + " " +
              field("family-name"),
          false);
    }
    address.email = field("email");
    address.phone = field("tel");
    address.street = field("street-address");
    address.city = field("address-level2");
    address.state = field("address-level1");
    address.postal_code = field("postal-code");
    address.country = base::ToUpperASCII(field("country"));
    // A malformed country is dropped on its own, not the whole address.
    if (!address.country.empty() &&
        (address.country.size() != 2 ||
         !std::ranges::all_of(address.country, base::IsAsciiAlpha<char>))) {
      address.country.clear();
    }
    if (address.street.empty() && address.name.empty() &&
        address.email.empty() && address.phone.empty()) {
      continue;
    }
    if (output.size() >= kMaxAddresses) {
      ++omitted;
      continue;
    }
    output.push_back(std::move(address));
  }
  return true;
}

void ReadSelected(const ImportSource& source, ImportData& data) {
  const bool safari = source.browser == "safari";
  auto read = [&](const char* kind, auto& output, auto reader) {
    if (!source.kinds.contains(kind)) {
      return;
    }
    int omitted = 0;
    if (!reader(omitted)) {
      output.clear();
      data.errors[kind] = kReadError;
    } else if (omitted) {
      data.omitted[kind] += omitted;
    }
  };
  read("bookmarks", data.bookmarks, [&](int& omitted) {
    return safari ? SafariBookmarks(source.path, data.bookmarks, omitted)
                  : FirefoxBookmarks(source.path, data.bookmarks, omitted);
  });
  read("history", data.history, [&](int& omitted) {
    return ReadHistory(source.path, safari, data.history, omitted);
  });
  if (!safari) {
    read("addresses", data.addresses, [&](int& omitted) {
      return FirefoxAddresses(source.path, data.addresses, omitted);
    });
  }
}

}  // namespace

std::map<std::string, int> CountOtherImport(const ImportSource& source) {
  ImportData data;
  ReadSelected(source, data);
  std::map<std::string, int> counts;
  auto count = [&](const char* kind, size_t size) {
    if (source.kinds.contains(kind) && !data.errors.contains(kind)) {
      counts[kind] = static_cast<int>(size);
    }
  };
  count("bookmarks", CollectBookmarks(data.bookmarks, nullptr));
  count("history", data.history.size());
  count("addresses", data.addresses.size());
  if (source.kinds.contains("cookies")) {
    if (auto cookies = CountImportCookies(source)) {
      counts["cookies"] = *cookies;
    }
  }
  return counts;
}

void ReadOtherImport(const ImportSource& source, ImportData& data) {
  ReadSelected(source, data);
  if (source.kinds.contains("cookies") && source.browser != "safari") {
    ReadImportCookies(source, data);
  }
  if (source.browser != "safari" &&
      (!data.history.empty() || !data.bookmarks.empty())) {
    constexpr char kQuery[] =
        "SELECT p.page_url, i.icon_url, i.data FROM moz_icons i "
        "JOIN moz_icons_to_pages m ON m.icon_id=i.id "
        "JOIN moz_pages_w_icons p ON p.id=m.page_id "
        "WHERE length(i.data) BETWEEN 57 AND 131072 LIMIT 400000";
    ReadImportIcons(source.path.AppendASCII("favicons.sqlite"), kQuery, data);
  }
}

}  // namespace squishy_shell
