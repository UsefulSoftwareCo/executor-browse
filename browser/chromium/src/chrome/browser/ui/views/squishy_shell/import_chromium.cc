// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/squishy_shell/import_chromium.h"

#include <algorithm>
#include <cstdint>
#include <map>
#include <optional>
#include <set>
#include <string>
#include <string_view>
#include <utility>

#include "base/files/file_util.h"
#include "base/json/json_reader.h"
#include "base/strings/strcat.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_util.h"
#include "base/values.h"
#include "chrome/browser/ui/views/squishy_shell/import_cookies.h"
#include "chrome/browser/ui/views/squishy_shell/import_sources.h"
#include "chrome/browser/ui/views/squishy_shell/import_sql.h"
#include "components/autofill/core/browser/field_types.h"
#include "third_party/sqlite/sqlite3.h"

namespace squishy_shell {
namespace {

constexpr char kReadError[] =
    "Couldn't read this data. Check file access and retry.";

std::optional<base::DictValue> ReadDictionary(const base::FilePath& path) {
  return base::JSONReader::ReadDict(ReadImportFile(path, 16 << 20),
                                    base::JSON_PARSE_RFC, 140);
}

size_t CountBookmarkUrls(const base::ListValue& children) {
  size_t count = 0;
  for (const auto& child : children) {
    const auto* entry = child.GetIfDict();
    const auto* type = entry ? entry->FindString("type") : nullptr;
    if (!type) {
      continue;
    }
    if (*type == "url") {
      ++count;
    } else if (const auto* nested = entry->FindList("children")) {
      count += CountBookmarkUrls(*nested);
    }
  }
  return count;
}

// Malformed entries are skipped. Past the bookmark limit, the remaining URLs
// are counted as omitted instead of failing the whole category.
void BookmarkChildren(const base::ListValue& children,
                      bool other,
                      size_t& remaining,
                      int& omitted,
                      std::vector<ImportBookmark>& output) {
  for (const auto& child : children) {
    const auto* entry = child.GetIfDict();
    const auto* type = entry ? entry->FindString("type") : nullptr;
    if (!type || (*type != "folder" && *type != "url")) {
      continue;
    }
    const auto* nested = entry->FindList("children");
    if (remaining == 0) {
      omitted += *type == "url" ? 1
                 : nested       ? static_cast<int>(CountBookmarkUrls(*nested))
                                : 0;
      continue;
    }
    --remaining;
    ImportBookmark item;
    item.other = other;
    if (const auto* title = entry->FindString("name")) {
      item.title = *title;
    }
    if (*type == "folder") {
      if (nested) {
        BookmarkChildren(*nested, false, remaining, omitted, item.children);
      }
      if (item.title.empty()) {
        item.title = "Untitled folder";
      }
    } else {
      const auto* url = entry->FindString("url");
      if (!url || url->size() > kImportMaxUrlBytes) {
        continue;
      }
      item.url = GURL(*url);
      if (!IsImportBookmarkUrl(item.url)) {
        continue;
      }
      if (item.title.empty()) {
        item.title = item.url.spec();
      }
    }
    output.push_back(std::move(item));
  }
}

bool ReadBookmarks(const ImportSource& source,
                   std::vector<ImportBookmark>& output,
                   int& omitted) {
  size_t remaining = kImportMaxBookmarks;
  bool found = false;
  for (const auto* file : {"Bookmarks", "AccountBookmarks"}) {
    const auto path = source.path.AppendASCII(file);
    if (!base::PathExists(path)) {
      continue;
    }
    const auto document = ReadDictionary(path);
    const auto* roots = document ? document->FindDict("roots") : nullptr;
    if (!roots) {
      return false;
    }
    for (std::string_view key : {"bookmark_bar", "other", "synced"}) {
      const auto* root = roots->FindDict(key);
      if (!root) {
        continue;
      }
      found = true;
      const auto* children = root->FindList("children");
      if (!children) {
        continue;
      }
      if (key == "synced" && !children->empty()) {
        ImportBookmark mobile;
        const auto* title = root->FindString("name");
        mobile.title = title && !title->empty() ? *title : "Mobile bookmarks";
        mobile.other = true;
        BookmarkChildren(*children, false, remaining, omitted, mobile.children);
        output.push_back(std::move(mobile));
      } else {
        BookmarkChildren(*children, key != "bookmark_bar", remaining, omitted,
                         output);
      }
    }
  }
  // Arc can keep all of its bookmarks in the sidebar.
  return found || source.browser == "arc";
}

bool ReadHistory(const base::FilePath& dir,
                 std::vector<ImportVisit>& output,
                 int& omitted) {
  auto db = ImportDatabase::Open(dir.AppendASCII("History"));
  if (!db) {
    return false;
  }
  constexpr char kFilter[] = "hidden=0 AND visit_count>0 AND last_visit_time>0";
  // Only sort integer row ids, then fetch titles and URLs for retained rows.
  // Chromium stores no index on last_visit_time and sorts in memory.
  const auto query = base::StrCat(
      {"SELECT url,title,last_visit_time,visit_count,typed_count FROM "
       "(SELECT rowid AS item FROM urls WHERE ",
       kFilter, " ORDER BY last_visit_time DESC LIMIT ",
       base::NumberToString(kImportMaxHistory),
       ") newest CROSS JOIN urls ON urls.rowid=newest.item"});
  const auto now = base::Time::Now();
  size_t budget = 256 << 20;
  size_t rows = 0;
  const bool read = db->Read(query.c_str(), [&](sqlite3_stmt* row) {
    ++rows;
    GURL url(SqlText(row, 0));
    const auto when = base::Time::FromDeltaSinceWindowsEpoch(
        base::Microseconds(sqlite3_column_int64(row, 2)));
    if (!IsImportUrl(url) || when < base::Time::UnixEpoch() || when > now) {
      return true;
    }
    auto title = SqlText(row, 1);
    const size_t bytes = title.size() + url.spec().size();
    if (bytes > budget) {
      ++omitted;
      return true;
    }
    budget -= bytes;
    const int visits = std::max(1, sqlite3_column_int(row, 3));
    output.push_back({std::move(url), std::move(title), when, visits,
                      std::clamp(sqlite3_column_int(row, 4), 0, visits)});
    return true;
  });
  if (!read) {
    return false;
  }
  if (rows >= kImportMaxHistory) {
    const auto total = db->ReadInt(
        base::StrCat({"SELECT COUNT(*) FROM urls WHERE ", kFilter}).c_str());
    if (total && static_cast<size_t>(*total) > rows) {
      omitted += static_cast<int>(*total - static_cast<int64_t>(rows));
    }
  }
  return true;
}

constexpr size_t kMaxExtensions = 1000;
constexpr size_t kMaxAddresses = 1000;

bool ReadExtensions(const base::FilePath& dir,
                    std::vector<ImportExtension>& output,
                    int& omitted) {
  bool found = false;
  std::set<std::string> excluded;
  std::set<std::string> seen;
  for (const auto* file : {"Secure Preferences", "Preferences"}) {
    const auto path = dir.AppendASCII(file);
    if (!base::PathExists(path)) {
      continue;
    }
    const auto preferences = ReadDictionary(path);
    if (!preferences) {
      return false;
    }
    found = true;
    const auto* settings =
        preferences->FindDictByDottedPath("extensions.settings");
    if (!settings) {
      continue;
    }
    for (auto [id, value] : *settings) {
      const auto* extension = value.GetIfDict();
      if (!extension || id.size() != 32 || !std::ranges::all_of(id, [](char c) {
            return c >= 'a' && c <= 'p';
          })) {
        continue;
      }
      if (extension->FindByDottedPath("manifest.theme") ||
          extension->FindByDottedPath("manifest.app") ||
          extension->FindInt("blacklist_state").value_or(0) != 0 ||
          extension->FindInt("omaha_blocklist_state").value_or(0) != 0 ||
          extension->FindInt("extension_telemetry_service_blocklist_state")
                  .value_or(0) != 0) {
        excluded.insert(id);
        continue;
      }
      if (!extension->FindBool("from_webstore").value_or(false) ||
          extension->FindBool("was_installed_by_default").value_or(false) ||
          !seen.insert(id).second) {
        continue;
      }
      const auto* name = extension->FindStringByDottedPath("manifest.name");
      const bool named = name && !name->empty() && name->size() <= 256 &&
                         !name->starts_with("__MSG_");
      const auto* reasons = extension->FindList("disable_reasons");
      const bool disabled =
          (reasons && !reasons->empty()) ||
          extension->FindInt("disable_reasons").value_or(0) != 0 ||
          extension->FindInt("state").value_or(1) != 1;
      ImportExtension item{id, named ? *name : id, disabled, {}};
      // The source's grants. HasImportGrants only shares a review when every
      // requested permission was both granted and active, so withheld hosts
      // and site restrictions still lead to an individual review.
      const auto* active = extension->FindDict("active_permissions");
      const auto* granted = extension->FindDict("granted_permissions");
      if (!disabled && active && granted) {
        item.access.Set("active", active->Clone());
        item.access.Set("granted", granted->Clone());
      }
      output.push_back(std::move(item));
    }
  }
  // Blocklist entries can live in a different preferences file.
  std::erase_if(output,
                [&](const auto& item) { return excluded.contains(item.id); });
  if (output.size() > kMaxExtensions) {
    omitted += static_cast<int>(output.size() - kMaxExtensions);
    output.resize(kMaxExtensions);
  }
  return found;
}

// Keeps any profile with something worth filling in. A malformed country is
// dropped on its own rather than discarding the whole address.
bool KeepAddress(ImportAddress& address) {
  if (!address.country.empty() &&
      (address.country.size() != 2 ||
       !std::ranges::all_of(address.country, base::IsAsciiAlpha<char>))) {
    address.country.clear();
  }
  return !address.street.empty() || !address.name.empty() ||
         !address.email.empty() || !address.phone.empty();
}

bool ReadAddresses(const base::FilePath& dir,
                   std::vector<ImportAddress>& output,
                   int& omitted) {
  // Persisted FieldType ids for plain address fields only.
  constexpr char kQuery[] =
      "SELECT guid,type,value FROM address_type_tokens "
      "WHERE type IN (7,9,14,33,34,35,36,77) AND value<>''";
  std::map<std::string, ImportAddress> profiles;
  const bool success = ReadImportRows(
      dir.AppendASCII("Web Data"), kQuery, [&](sqlite3_stmt* row) {
        auto guid = SqlText(row, 0);
        if (guid.empty() || guid.size() > 64) {
          return true;
        }
        auto& address = profiles[guid];
        auto value = SqlText(row, 2);
        switch (sqlite3_column_int(row, 1)) {
          case autofill::NAME_FULL:
            address.name = std::move(value);
            break;
          case autofill::EMAIL_ADDRESS:
            address.email = std::move(value);
            break;
          case autofill::PHONE_HOME_WHOLE_NUMBER:
            address.phone = std::move(value);
            break;
          case autofill::ADDRESS_HOME_CITY:
            address.city = std::move(value);
            break;
          case autofill::ADDRESS_HOME_STATE:
            address.state = std::move(value);
            break;
          case autofill::ADDRESS_HOME_ZIP:
            address.postal_code = std::move(value);
            break;
          case autofill::ADDRESS_HOME_COUNTRY:
            address.country = base::ToUpperASCII(value);
            break;
          case autofill::ADDRESS_HOME_STREET_ADDRESS:
            address.street = std::move(value);
            break;
        }
        return true;
      });
  if (!success) {
    return false;
  }
  for (auto& [guid, address] : profiles) {
    if (!KeepAddress(address)) {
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
  if (source.kinds.contains("bookmarks")) {
    size_t previous = data.bookmarks.size();
    int omitted = 0;
    if (!ReadBookmarks(source, data.bookmarks, omitted)) {
      data.bookmarks.resize(previous);
      data.errors["bookmarks"] = kReadError;
    } else if (omitted) {
      data.omitted["bookmarks"] += omitted;
    }
  }
  if (source.kinds.contains("history")) {
    int omitted = 0;
    if (!ReadHistory(source.path, data.history, omitted)) {
      data.history.clear();
      data.errors["history"] = kReadError;
    } else if (omitted) {
      data.omitted["history"] += omitted;
    }
  }
  if (source.kinds.contains("extensions")) {
    int omitted = 0;
    if (!ReadExtensions(source.path, data.extensions, omitted)) {
      data.extensions.clear();
      data.errors["extensions"] = kReadError;
    } else if (omitted) {
      data.omitted["extensions"] += omitted;
    }
  }
  if (source.kinds.contains("addresses")) {
    int omitted = 0;
    if (!ReadAddresses(source.path, data.addresses, omitted)) {
      data.addresses.clear();
      data.errors["addresses"] = kReadError;
    } else if (omitted) {
      data.omitted["addresses"] += omitted;
    }
  }
}

}  // namespace

bool HasImportGrants(const base::DictValue& access,
                     const base::DictValue& required) {
  for (const auto* key : {"active", "granted"}) {
    const auto* permissions = access.FindDict(key);
    if (!permissions) {
      return false;
    }
    for (const auto* field :
         {"api", "manifest_permissions", "explicit_host", "scriptable_host"}) {
      const auto* prior = permissions->FindList(field);
      const auto* requested = required.FindList(field);
      if (!prior || !requested ||
          !std::ranges::all_of(*requested, [&](const auto& permission) {
            return std::ranges::contains(*prior, permission);
          })) {
        return false;
      }
    }
  }
  return true;
}

std::map<std::string, int> CountChromiumImport(const ImportSource& source) {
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
  count("extensions", data.extensions.size());
  count("addresses", data.addresses.size());
  // Counting never touches the OS keychain; values are decrypted on import.
  if (source.kinds.contains("cookies")) {
    if (auto cookies = CountImportCookies(source)) {
      counts["cookies"] = *cookies;
    }
  }
  return counts;
}

void ReadChromiumImport(const ImportSource& source, ImportData& data) {
  ReadSelected(source, data);
  if (source.kinds.contains("cookies")) {
    ReadImportCookies(source, data);
  }
  constexpr char kQuery[] =
      "SELECT m.page_url,f.url,b.image_data FROM icon_mapping m "
      "JOIN favicons f ON f.id=m.icon_id "
      "JOIN favicon_bitmaps b ON b.icon_id=m.icon_id "
      "WHERE b.width BETWEEN 1 AND 256 AND b.height BETWEEN 1 AND 256 "
      "AND length(b.image_data) BETWEEN 57 AND 131072 LIMIT 400000";
  ReadImportIcons(source.path.AppendASCII("Favicons"), kQuery, data);
}

}  // namespace squishy_shell
