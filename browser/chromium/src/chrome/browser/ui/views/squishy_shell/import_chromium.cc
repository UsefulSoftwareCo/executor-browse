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
#include <vector>

#include "base/files/file_util.h"
#include "base/json/json_reader.h"
#include "base/strings/strcat.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_util.h"
#include "base/values.h"
#include "chrome/browser/ui/views/squishy_shell/import_cookies.h"
#include "chrome/browser/ui/views/squishy_shell/import_sources.h"
#include "chrome/browser/ui/views/squishy_shell/import_sql.h"
#include "chrome/browser/ui/views/squishy_shell/import_ublock.h"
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

// extensions::mojom::ManifestLocation, as the source browser stores it.
constexpr int kLocationUnpacked = 4;
constexpr int kLocationComponent = 5;
constexpr int kLocationCommandLine = 8;
constexpr int kLocationExternalComponent = 10;

bool IsBlocked(const base::DictValue& extension) {
  return extension.FindInt("blacklist_state").value_or(0) != 0 ||
         extension.FindInt("omaha_blocklist_state").value_or(0) != 0 ||
         extension.FindInt("extension_telemetry_service_blocklist_state")
                 .value_or(0) != 0;
}

bool IsDisabled(const base::DictValue& extension) {
  const auto* reasons = extension.FindList("disable_reasons");
  return (reasons && !reasons->empty()) ||
         extension.FindInt("disable_reasons").value_or(0) != 0 ||
         extension.FindInt("state").value_or(1) != 1;
}

// Newer Chrome switches uBlock Origin off by itself, for its old manifest
// version. That was not the person's choice.
bool IsOnlyOutdated(const base::DictValue& extension) {
  constexpr int kUnsupportedManifestVersion = 1 << 23;
  const auto* reasons = extension.FindList("disable_reasons");
  return reasons
             ? reasons->size() == 1 &&
                   reasons->front() == kUnsupportedManifestVersion
             : extension.FindInt("disable_reasons") ==
                   kUnsupportedManifestVersion;
}

// The name for a list of extensions. Preferences keep the manifest of a store
// extension only. An unpacked one goes by its folder's name: its files can be
// in a place that makes the system ask for access, so they are not opened.
std::string ExtensionName(const std::string& id,
                          const base::DictValue& extension,
                          bool folder) {
  const auto* name = extension.FindStringByDottedPath("manifest.name");
  if (name && !name->empty() && name->size() <= 256 &&
      !name->starts_with("__MSG_")) {
    return *name;
  }
  if (const auto* path = extension.FindString("path"); folder && path) {
    auto last = base::FilePath::FromUTF8Unsafe(*path).BaseName().AsUTF8Unsafe();
    if (!last.empty() && last.size() <= 256) {
      return last;
    }
  }
  return id;
}

struct ExtensionLists {
  std::vector<ImportExtension> store;
  std::vector<ImportLeftOut> left_out;
  // The copies of uBlock Origin, and whether each was on.
  std::vector<std::pair<std::string, bool>> ublock;
  bool ublock_off = true;
  int omitted = 0;
};

std::optional<ExtensionLists> ReadExtensions(const base::FilePath& dir) {
  bool found = false;
  // One extension's entry can be spread over both files.
  std::vector<std::string> order;
  std::map<std::string, base::DictValue> entries;
  for (const auto* file : {"Secure Preferences", "Preferences"}) {
    const auto path = dir.AppendASCII(file);
    if (!base::PathExists(path)) {
      continue;
    }
    auto preferences = ReadDictionary(path);
    if (!preferences) {
      return std::nullopt;
    }
    found = true;
    auto* settings = preferences->FindDictByDottedPath("extensions.settings");
    if (!settings) {
      continue;
    }
    for (auto [id, value] : *settings) {
      auto* extension = value.GetIfDict();
      if (!extension || id.size() != 32 || !std::ranges::all_of(id, [](char c) {
            return c >= 'a' && c <= 'p';
          })) {
        continue;
      }
      auto [entry, added] = entries.try_emplace(id);
      if (added) {
        order.push_back(id);
      }
      // The first file is the protected one, so its values win.
      auto merged = std::move(*extension);
      merged.Merge(std::move(entry->second));
      entry->second = std::move(merged);
    }
  }
  if (!found) {
    return std::nullopt;
  }

  ExtensionLists lists;
  for (const auto& id : order) {
    const auto& extension = entries.at(id);
    const bool store = extension.FindBool("from_webstore").value_or(false);
    const auto location = extension.FindInt("location");
    const bool disabled = IsDisabled(extension);
    if (IsUBlockOrigin(id)) {
      // An entry without a location is what an uninstalled one leaves behind.
      if (location || store) {
        const bool blocked = IsBlocked(extension);
        lists.ublock.emplace_back(id, !disabled && !blocked);
        if (!blocked && (!disabled || IsOnlyOutdated(extension))) {
          lists.ublock_off = false;
        }
      }
      continue;
    }
    const bool folder =
        location == kLocationUnpacked || location == kLocationCommandLine;
    std::string reason;
    if (extension.FindBool("was_installed_by_default").value_or(false) ||
        location == kLocationComponent ||
        location == kLocationExternalComponent) {
      continue;  // Part of the source browser.
    } else if (IsBlocked(extension)) {
      reason = "blocked";
    } else if (extension.FindByDottedPath("manifest.theme")) {
      reason = "theme";
    } else if (extension.FindByDottedPath("manifest.app")) {
      reason = "app";
    } else if (!store) {
      if (!location) {
        continue;
      }
      reason = folder ? "folder" : "other";
    }
    if (!reason.empty()) {
      if (lists.left_out.size() < kMaxExtensions) {
        lists.left_out.push_back({id, ExtensionName(id, extension, folder),
                                  std::move(reason), disabled});
      }
      continue;
    }
    if (lists.store.size() >= kMaxExtensions) {
      ++lists.omitted;
      continue;
    }
    ImportExtension item{
        id, ExtensionName(id, extension, /*folder=*/false), disabled, {}};
    // The source's grants. HasImportGrants only shares a review when every
    // requested permission was both granted and active, so withheld hosts
    // and site restrictions still lead to an individual review.
    const auto* active = extension.FindDict("active_permissions");
    const auto* granted = extension.FindDict("granted_permissions");
    if (!disabled && active && granted) {
      item.access.Set("active", active->Clone());
      item.access.Set("granted", granted->Clone());
    }
    lists.store.push_back(std::move(item));
  }
  return lists;
}

// The copy that was on has the settings the person uses. A copy that was
// removed or replaced can leave old settings behind.
std::optional<base::DictValue> ReadUBlock(const base::FilePath& dir,
                                          const ExtensionLists& lists) {
  const auto used = std::ranges::find_if(
      lists.ublock, [](const auto& copy) { return copy.second; });
  const auto& copy = used != lists.ublock.end() ? *used : lists.ublock.front();
  return ReadUBlockSettings(dir, copy.first);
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

void ReadSelected(const ImportSource& source,
                  ImportData& data,
                  bool read_ublock) {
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
    if (auto lists = ReadExtensions(source.path)) {
      data.has_ublock = !lists->ublock.empty();
      data.ublock_off = data.has_ublock && lists->ublock_off;
      if (read_ublock && data.has_ublock) {
        data.ublock = ReadUBlock(source.path, *lists);
      }
      data.extensions = std::move(lists->store);
      data.left_out = std::move(lists->left_out);
      if (lists->omitted) {
        data.omitted["extensions"] += lists->omitted;
      }
    } else {
      data.errors["extensions"] = kReadError;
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
  // The settings are only copied for an import, not to count.
  ReadSelected(source, data, /*read_ublock=*/false);
  std::map<std::string, int> counts;
  auto count = [&](const char* kind, size_t size) {
    if (source.kinds.contains(kind) && !data.errors.contains(kind)) {
      counts[kind] = static_cast<int>(size);
    }
  };
  count("bookmarks", CollectBookmarks(data.bookmarks, nullptr));
  count("history", data.history.size());
  // Everything the source has, so the result can say what was left out.
  count("extensions", data.extensions.size() + data.left_out.size() +
                          (data.has_ublock ? 1 : 0));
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
  ReadSelected(source, data, /*read_ublock=*/true);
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
