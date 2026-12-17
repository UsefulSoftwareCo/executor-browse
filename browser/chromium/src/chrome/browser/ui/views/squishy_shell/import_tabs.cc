// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/squishy_shell/import_tabs.h"

#include <algorithm>
#include <cstdint>
#include <deque>
#include <map>
#include <set>
#include <string>
#include <string_view>
#include <tuple>
#include <utility>
#include <vector>

#include "base/containers/span_reader.h"
#include "base/files/file.h"
#include "base/files/file_enumerator.h"
#include "base/files/file_util.h"
#include "base/json/json_reader.h"
#include "base/pickle.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_util.h"
#include "base/strings/string_view_util.h"
#include "base/strings/utf_string_conversions.h"
#include "base/values.h"
#include "build/build_config.h"
#include "chrome/browser/ui/views/squishy_shell/import_cookies.h"
#include "chrome/browser/ui/views/squishy_shell/import_sources.h"

namespace squishy_shell {
namespace {

constexpr size_t kMaxTabs = 500;
constexpr size_t kMaxFileSize = 32 * 1024 * 1024;
constexpr size_t kMaxDecodedFileSize = 256 * 1024 * 1024;
constexpr size_t kMaxCommands = 200000;
constexpr size_t kMaxArcItems = 50000;

// components/sessions/core/command_storage_backend.cc
constexpr uint32_t kSessionSignature = 0x53534e53;  // "SNSS"
constexpr uint32_t kSessionVersion = 3;             // kFileVersionWithMarker
constexpr uint32_t kEncryptedSessionVersion = 5;    // ...EncryptedWithOSCrypt

bool IsFirefox(const ImportSource& source) {
  return source.browser == "firefox" || source.browser == "zen";
}

struct SessionFile {
  int64_t stamp = 0;
  base::FilePath path;
  bool encrypted = false;
};

// Only the main window list is eligible. Tabs_* is the recently closed list.
SessionFile NewestSnapshot(const base::FilePath& dir, bool encrypted) {
  if (base::IsLink(dir) || !base::DirectoryExists(dir)) {
    return {};
  }
  base::FileEnumerator files(dir, false, base::FileEnumerator::FILES,
                             FILE_PATH_LITERAL("Session_*"));
  SessionFile newest{.encrypted = encrypted};
  for (auto entry = files.Next(); !entry.empty(); entry = files.Next()) {
    std::string name = entry.BaseName().MaybeAsASCII();
    int64_t stamp;
    if (name.starts_with("Session_") &&
        base::StringToInt64(std::string_view(name).substr(8), &stamp) &&
        stamp > newest.stamp) {
      newest.stamp = stamp;
      newest.path = entry;
    }
  }
  if (newest.path.empty() || !IsImportFile(newest.path)) {
    return {};
  }
  return newest;
}

// Newest first. Sessions_Encrypted (Chrome 148+) wins a tie; an older
// cleartext snapshot remains a fallback when the key is unavailable.
std::vector<SessionFile> ChromiumSnapshots(const ImportSource& source) {
  std::vector<SessionFile> files;
  for (bool encrypted : {true, false}) {
    auto file = NewestSnapshot(
        source.path.AppendASCII(encrypted ? "Sessions_Encrypted" : "Sessions"),
        encrypted);
    if (!file.path.empty()) {
      files.push_back(std::move(file));
    }
  }
  std::stable_sort(files.begin(), files.end(),
                   [](const SessionFile& a, const SessionFile& b) {
                     return a.stamp > b.stamp;
                   });
  return files;
}

// Newest first. Firefox writes recovery.jsonlz4 while running and
// sessionstore.jsonlz4 on shutdown. sessionstore.js predates Firefox 56.
std::vector<base::FilePath> FirefoxSnapshots(const ImportSource& source) {
  std::vector<std::pair<base::Time, base::FilePath>> found;
  for (auto path : {source.path.AppendASCII("sessionstore-backups")
                        .AppendASCII("recovery.jsonlz4"),
                    source.path.AppendASCII("sessionstore.jsonlz4"),
                    source.path.AppendASCII("sessionstore.js")}) {
    base::File::Info info;
    if (IsImportFile(path) && base::GetFileInfo(path, &info)) {
      found.emplace_back(info.last_modified, std::move(path));
    }
  }
  std::stable_sort(
      found.begin(), found.end(),
      [](const auto& a, const auto& b) { return a.first > b.first; });
  std::vector<base::FilePath> paths;
  for (auto& [modified, path] : found) {
    paths.push_back(std::move(path));
  }
  return paths;
}

base::FilePath ArcFile(const ImportSource& source) {
  auto root = source.path.DirName();
  if (root.BaseName().MaybeAsASCII() == "User Data") {
    root = root.DirName();
  }
  auto path = root.AppendASCII("StorableSidebar.json");
  return IsImportFile(path) ? path : base::FilePath();
}

bool MayOpen(const GURL& url) {
  return url.is_valid() && url.SchemeIsHTTPOrHTTPS();
}

struct TabList {
  const ImportSource& source;
  ImportData& data;
  std::set<std::tuple<std::string, std::string, bool>> seen;

  void Add(const GURL& url,
           const std::string& title,
           bool pinned,
           const std::string& space) {
    const char* kind = pinned ? "pinnedTabs" : "tabs";
    if (!source.kinds.contains(kind) ||
        !seen.emplace(space, url.spec(), pinned).second) {
      return;
    }
    if (data.tabs.size() >= kMaxTabs) {
      ++data.omitted[kind];
      return;
    }
    data.tabs.push_back({url, title, pinned, space});
  }
};

struct Navigation {
  std::string_view url;
  std::u16string title;
};

struct Tab {
  int window = -1;
  int position = -1;
  bool pinned = false;
  int current = 0;
  std::map<int, Navigation> entries;

  void Prune(int start, int count) {
    if (current >= start) {
      current = current < start + count ? start - 1 : current - count;
    }
    entries.erase(entries.lower_bound(start),
                  entries.lower_bound(start + count));
    auto it = entries.lower_bound(start + count);
    while (it != entries.end()) {
      auto entry = entries.extract(it++);
      entry.key() -= count;
      entries.insert(std::move(entry));
    }
  }
};

// The v3 record types are defined in components/sessions/core/
// session_service_commands.cc. Read just the tab list and navigation prefix
// here. Full session replay would also deserialize page state and form data.
enum Command : uint8_t {
  kTabWindow = 0,
  kTabPosition = 2,
  kUpdateNavigation = 6,
  kSelection = 7,
  kWindowType = 9,
  kPinned = 12,
  kTabClosed = 16,
  kWindowClosed = 17,
  kPrune = 24,
  kInitialState = 255,
};

// Each record is the command id byte followed by its payload.
using Records = std::vector<base::span<const uint8_t>>;

bool SplitSession(std::string_view contents, Records& records) {
  base::SpanReader input(base::as_byte_span(contents));
  if (input.ReadU32LittleEndian() != kSessionSignature ||
      input.ReadU32LittleEndian() != kSessionVersion) {
    return false;
  }
  while (input.remaining()) {
    auto size = input.ReadU16LittleEndian();
    if (!size || !*size || records.size() >= kMaxCommands) {
      return false;
    }
    auto record = input.Read(*size);
    if (!record) {
      return false;
    }
    records.push_back(*record);
  }
  return true;
}

// components/sessions/core/session_command.cc SerializeWithEncryption(): a
// 32-bit size, then os_crypt_async's prefixed ciphertext of the id + payload.
bool SplitEncryptedSession(std::string_view contents,
                           import_tabs_internal::SessionDecryptor decrypt,
                           std::deque<std::string>& plaintext,
                           Records& records) {
  base::SpanReader input(base::as_byte_span(contents));
  if (input.ReadU32LittleEndian() != kSessionSignature ||
      input.ReadU32LittleEndian() != kEncryptedSessionVersion) {
    return false;
  }
  while (input.remaining()) {
    auto size = input.ReadU32LittleEndian();
    if (!size || !*size || records.size() >= kMaxCommands) {
      return false;
    }
    auto sealed = input.Read(*size);
    if (!sealed) {
      return false;
    }
    auto opened = decrypt(*sealed);
    if (!opened || opened->empty()) {
      return false;
    }
    // A deque never relocates existing strings, so the spans stay valid.
    records.push_back(
        base::as_byte_span(plaintext.emplace_back(std::move(*opened))));
  }
  return true;
}

bool ReadCommands(const Records& records, TabList& list) {
  bool complete = false;
  std::map<int, Tab> tabs;
  std::set<int> normal_windows;
  for (auto record : records) {
    auto kind = record.take_first<1>()[0];
    if (kind == kInitialState) {
      complete = true;
      continue;
    }
    if (kind == kUpdateNavigation) {
      auto pickle = base::PickleIterator::WithData(record);
      int id, index;
      Navigation entry;
      if (!pickle.ReadInt(&id) || !pickle.ReadInt(&index) || index < 0 ||
          !pickle.ReadStringPiece(&entry.url) ||
          !pickle.ReadString16(&entry.title)) {
        return false;
      }
      auto& entries = tabs[id].entries;
      entries[index] = std::move(entry);
      // Bound the work of reindexing on subsequent navigation prunes.
      if (entries.size() > 512) {
        return false;
      }
      continue;
    }
    base::SpanReader payload(record);
    auto id = payload.ReadI32LittleEndian();
    auto value = payload.ReadI32LittleEndian();
    switch (kind) {
      case kTabWindow:
      case kTabPosition:
      case kSelection:
      case kWindowType:
      case kPrune:
        if (!id || !value) {
          return false;
        }
        if (kind == kTabWindow) {
          tabs[*value].window = *id;
        } else if (kind == kTabPosition) {
          tabs[*id].position = *value;
        } else if (kind == kSelection) {
          tabs[*id].current = *value;
        } else if (kind == kWindowType) {
          if (*value == 0) {
            normal_windows.insert(*id);
          } else {
            normal_windows.erase(*id);
          }
        } else {
          auto count = payload.ReadI32LittleEndian();
          if (!count || *count <= 0 || *value < 0 ||
              *value > INT32_MAX - *count) {
            return false;
          }
          tabs[*id].Prune(*value, *count);
        }
        break;
      case kPinned:
        if (!id || record.size() < 5) {
          return false;
        }
        tabs[*id].pinned = record[4] != 0;
        break;
      case kTabClosed:
      case kWindowClosed:
        if (!id) {
          return false;
        }
        if (kind == kTabClosed) {
          tabs.erase(*id);
        } else {
          normal_windows.erase(*id);
        }
        break;
      default:
        break;
    }
  }
  if (!complete) {
    return false;
  }
  std::vector<const Tab*> ordered;
  for (const auto& [id, tab] : tabs) {
    if (normal_windows.contains(tab.window) &&
        tab.entries.contains(tab.current)) {
      ordered.push_back(&tab);
    }
  }
  std::stable_sort(ordered.begin(), ordered.end(),
                   [](const Tab* a, const Tab* b) {
                     if (a->pinned != b->pinned) {
                       return a->pinned;
                     }
                     return std::tie(a->window, a->position) <
                            std::tie(b->window, b->position);
                   });
  for (const auto* tab : ordered) {
    const auto& entry = tab->entries.at(tab->current);
    GURL url(entry.url);
    if (MayOpen(url)) {
      list.Add(url, base::UTF16ToUTF8(entry.title), tab->pinned, {});
    }
  }
  return true;
}

bool ReadSession(std::string_view contents,
                 const ImportSource& source,
                 ImportData& data) {
  Records records;
  TabList list{source, data, {}};
  return SplitSession(contents, records) && ReadCommands(records, list);
}

bool IsPrivate(const base::DictValue& value) {
  return value.FindBool("isPrivate").value_or(false) ||
         value.FindBool("isIncognito").value_or(false);
}

bool InProfile(const base::DictValue* descriptor, std::string_view profile) {
  if (!descriptor || descriptor->contains("default")) {
    return profile == "Default";
  }
  const auto* custom =
      descriptor->FindStringByDottedPath("custom._0.directoryBasename");
  return custom && *custom == profile;
}

std::string Label(const base::DictValue& value, std::string_view fallback) {
  const auto* title = value.FindString("title");
  auto name = title ? base::TrimWhitespaceASCII(*title, base::TRIM_ALL)
                    : std::string_view();
  return std::string(
      base::TruncateUTF8ToByteSize(name.empty() ? fallback : name, 64));
}

struct ArcTree {
  TabList& list;
  std::map<std::string_view, const base::DictValue*> items;
  std::set<std::string_view> visited;

  void Walk(std::string_view id,
            const std::string& space,
            bool pinned,
            std::vector<ImportBookmark>* bookmarks,
            size_t depth = 0) {
    const auto found = items.find(id);
    if (found == items.end() || !visited.insert(id).second || depth > 48) {
      return;
    }
    const auto& item = *found->second;
    if (IsPrivate(item) ||
        item.FindByDottedPath("data.list.automaticLiveFolderData")) {
      return;
    }
    if (const auto* tab = item.FindDictByDottedPath("data.tab")) {
      const auto* address = tab->FindString("savedURL");
      if (!address || IsPrivate(*tab)) {
        return;
      }
      GURL url(*address);
      if (!MayOpen(url)) {
        return;
      }
      const auto* title = item.FindString("title");
      if (!title || title->empty()) {
        title = tab->FindString("savedTitle");
      }
      const auto& name = title && !title->empty() ? *title : url.spec();
      list.Add(url, name, pinned, space);
      if (bookmarks) {
        bookmarks->push_back({name, url, {}});
      }
      return;
    }
    const auto* children = item.FindList("childrenIds");
    if (!children) {
      return;
    }
    const bool folder = bookmarks && item.FindDictByDottedPath("data.list");
    ImportBookmark nested;
    for (const auto& child : *children) {
      if (const auto* key = child.GetIfString()) {
        Walk(*key, space, pinned, folder ? &nested.children : bookmarks,
             depth + 1);
      }
    }
    if (folder && !nested.children.empty()) {
      nested.title = Label(item, "Folder");
      bookmarks->push_back(std::move(nested));
    }
  }

  void ReadSpace(const base::DictValue& item,
                 const std::string& space,
                 bool favorites) {
    ImportBookmark folder;
    folder.title = favorites ? "Arc Favorites" : space;
    const bool bookmarks = list.source.kinds.contains("bookmarks");
    const auto profile = list.source.path.BaseName().AsUTF8Unsafe();
    // Both versions of Arc store alternating descriptors and container IDs.
    for (const char* field :
         {"topAppsContainerIDs", "newContainerIDs", "containerIDs"}) {
      if (favorites != (std::string_view(field) == "topAppsContainerIDs")) {
        continue;
      }
      const auto* roots = item.FindList(field);
      if (!roots) {
        continue;
      }
      for (size_t i = 1; i < roots->size(); i += 2) {
        const auto& key = (*roots)[i - 1];
        const auto* id = (*roots)[i].GetIfString();
        if (!id) {
          continue;
        }
        const auto* descriptor = key.GetIfDict();
        auto matches = [&](std::string_view kind) {
          return descriptor ? descriptor->contains(kind)
                            : key.is_string() && key.GetString() == kind;
        };
        if (favorites ? (descriptor && InProfile(descriptor, profile))
                      : matches("pinned")) {
          if (bookmarks || list.source.kinds.contains("pinnedTabs")) {
            Walk(*id, space, true, bookmarks ? &folder.children : nullptr);
          }
        } else if (!favorites && matches("unpinned") &&
                   list.source.kinds.contains("tabs")) {
          Walk(*id, space, false, nullptr);
        }
      }
    }
    if (!folder.children.empty()) {
      list.data.bookmarks.push_back(std::move(folder));
    }
  }
};

bool ReadArc(std::string_view contents, TabList& list) {
  auto document =
      base::JSONReader::ReadDict(contents, base::JSON_PARSE_RFC, 64);
  const auto* containers =
      document ? document->FindListByDottedPath("sidebar.containers") : nullptr;
  if (!containers) {
    return false;
  }
  const auto profile = list.source.path.BaseName().AsUTF8Unsafe();
  for (size_t i = 0; i < containers->size(); ++i) {
    const auto* container = (*containers)[i].GetIfDict();
    const auto* items = container ? container->FindList("items") : nullptr;
    const auto* spaces = container ? container->FindList("spaces") : nullptr;
    const auto* marker = i ? (*containers)[i - 1].GetIfDict() : nullptr;
    if (!items || !spaces || items->empty() || IsPrivate(*container) ||
        (marker && !marker->contains("global") && !marker->contains("items"))) {
      continue;
    }
    if (items->size() > 2 * kMaxArcItems || spaces->size() > 2 * kMaxArcItems) {
      return false;
    }
    ArcTree tree{list, {}, {}};
    for (const auto& value : *items) {
      const auto* item = value.GetIfDict();
      if (const auto* id = item ? item->FindString("id") : nullptr) {
        tree.items.emplace(*id, item);
      }
    }
    tree.ReadSpace(*container, {}, true);
    int unnamed = 0;
    std::map<std::string, int> names;
    for (const auto& value : *spaces) {
      const auto* space = value.GetIfDict();
      if (!space || IsPrivate(*space) ||
          !InProfile(space->FindDict("profile"), profile)) {
        continue;
      }
      auto name = Label(*space, "");
      if (name.empty()) {
        name = "Space " + base::NumberToString(++unnamed);
      }
      // Squishy uses the label as part of the imported Space identity.
      const auto prefix = std::string(base::TruncateUTF8ToByteSize(name, 55));
      int& duplicate = names[name];
      while (duplicate != 0) {
        name = prefix + " (" + base::NumberToString(++duplicate) + ")";
        if (!names.contains(name)) {
          break;
        }
      }
      names[name] = 1;
      tree.ReadSpace(*space, name, false);
    }
    return true;
  }
  return false;
}

// Raw LZ4 block format (lz4_Block_format.md), as written by Mozilla's
// LZ4 compressor. Matches may overlap the bytes they produce.
std::optional<std::string> DecodeLz4Block(base::span<const uint8_t> input,
                                          size_t size) {
  std::string output;
  output.reserve(size);
  size_t pos = 0;
  auto extend = [&](size_t& length) {
    if (length != 15) {
      return true;
    }
    uint8_t more;
    do {
      if (pos >= input.size()) {
        return false;
      }
      more = input[pos++];
      length += more;
    } while (more == 255);
    return true;
  };
  while (pos < input.size()) {
    const uint8_t token = input[pos++];
    size_t literals = token >> 4;
    if (!extend(literals) || literals > input.size() - pos ||
        literals > size - output.size()) {
      return std::nullopt;
    }
    output.append(base::as_string_view(input.subspan(pos, literals)));
    pos += literals;
    if (pos == input.size()) {
      break;  // The last sequence has literals only.
    }
    if (input.size() - pos < 2) {
      return std::nullopt;
    }
    const size_t offset = input[pos] | (size_t{input[pos + 1]} << 8);
    pos += 2;
    size_t match = token & 15;
    if (!extend(match)) {
      return std::nullopt;
    }
    match += 4;
    if (!offset || offset > output.size() || match > size - output.size()) {
      return std::nullopt;
    }
    for (size_t from = output.size() - offset; match > 0; --match, ++from) {
      output.push_back(output[from]);
    }
  }
  if (output.size() != size) {
    return std::nullopt;
  }
  return output;
}

// browser/components/sessionstore: windows[].tabs[].entries[index - 1].
bool ReadFirefox(std::string_view json, TabList& list) {
  auto session = base::JSONReader::ReadDict(
      json, base::JSON_PARSE_RFC | base::JSON_REPLACE_INVALID_CHARACTERS);
  const auto* windows = session ? session->FindList("windows") : nullptr;
  if (!windows) {
    return false;
  }
  for (const auto& window_value : *windows) {
    const auto* window = window_value.GetIfDict();
    const auto* tabs = window ? window->FindList("tabs") : nullptr;
    if (!tabs || window->FindBool("isPrivate").value_or(false)) {
      continue;
    }
    for (const auto& tab_value : *tabs) {
      const auto* tab = tab_value.GetIfDict();
      const auto* entries = tab ? tab->FindList("entries") : nullptr;
      if (!entries || entries->empty()) {
        continue;
      }
      // `index` is 1-based. Firefox treats a missing index as the newest.
      const int count = static_cast<int>(entries->size());
      const int index =
          std::clamp(tab->FindInt("index").value_or(count), 1, count) - 1;
      const auto* entry = (*entries)[index].GetIfDict();
      const auto* address = entry ? entry->FindString("url") : nullptr;
      if (!address) {
        continue;
      }
      GURL url(*address);
      if (!MayOpen(url)) {
        continue;
      }
      const auto* title = entry->FindString("title");
      list.Add(url, title ? *title : std::string(),
               tab->FindBool("pinned").value_or(false), {});
    }
  }
  return true;
}

bool ReadFirefoxTabs(const ImportSource& source, ImportData& data) {
  for (const auto& path : FirefoxSnapshots(source)) {
    auto contents = ReadImportFile(path, kMaxFileSize);
    if (contents.empty()) {
      continue;
    }
    auto json = path.Extension() == FILE_PATH_LITERAL(".js")
                    ? std::make_optional(std::move(contents))
                    : import_tabs_internal::DecodeMozLz4(contents);
    TabList list{source, data, {}};
    if (json && ReadFirefox(*json, list)) {
      return true;
    }
  }
  return false;
}

bool ReadChromiumTabs(const ImportSource& source,
                      ImportData& data,
                      bool allow_keychain) {
  // Derive one key per os_crypt prefix, and only when needed.
  std::map<std::string, std::optional<std::vector<uint8_t>>> keys;
  auto decrypt =
      [&](base::span<const uint8_t> sealed) -> std::optional<std::string> {
    if (sealed.size() < 3) {
      return std::nullopt;
    }
    auto [key, added] =
        keys.try_emplace(std::string(base::as_string_view(sealed.first<3>())));
    if (added) {
      if (auto material = ReadBrowserSafeStoragePassword(source, key->first)) {
        key->second =
            PrepareChromiumKey(*material, BUILDFLAG(IS_MAC), BUILDFLAG(IS_WIN));
      }
    }
    if (!key->second) {
      return std::nullopt;
    }
    // Session records are binary SNSS pickles, not UTF-8 strings.
    return DecryptChromiumWithKey(sealed, *key->second, BUILDFLAG(IS_WIN),
                                  /*has_domain_hash=*/false, /*host_key=*/{},
                                  /*require_utf8=*/false);
  };
  for (const auto& file : ChromiumSnapshots(source)) {
    if (file.encrypted && !allow_keychain) {
      continue;
    }
    const auto contents = ReadImportFile(file.path, kMaxFileSize);
    if (file.encrypted ? import_tabs_internal::ReadEncryptedSession(
                             contents, decrypt, source, data)
                       : ReadSession(contents, source, data)) {
      return true;
    }
  }
  return false;
}

}  // namespace

namespace import_tabs_internal {

bool ReadEncryptedSession(std::string_view contents,
                          SessionDecryptor decrypt,
                          const ImportSource& source,
                          ImportData& data) {
  std::deque<std::string> plaintext;
  Records records;
  TabList list{source, data, {}};
  return SplitEncryptedSession(contents, decrypt, plaintext, records) &&
         ReadCommands(records, list);
}

std::optional<std::string> DecodeMozLz4(std::string_view contents) {
  constexpr std::string_view kMagic("mozLz40\0", 8);
  base::SpanReader input(base::as_byte_span(contents));
  auto magic = input.Read(kMagic.size());
  auto size = input.ReadU32LittleEndian();
  if (!magic || base::as_string_view(*magic) != kMagic || !size ||
      *size > kMaxDecodedFileSize) {
    return std::nullopt;
  }
  return DecodeLz4Block(input.remaining_span(), *size);
}

}  // namespace import_tabs_internal

bool HasImportTabs(const ImportSource& source) {
  if (source.browser == "arc") {
    return !ArcFile(source).empty();
  }
  if (IsFirefox(source)) {
    return !FirefoxSnapshots(source).empty();
  }
  return !ChromiumSnapshots(source).empty();
}

void ReadImportTabs(const ImportSource& source,
                    ImportData& data,
                    bool allow_keychain) {
  const bool arc = source.browser == "arc";
  const bool tabs =
      source.kinds.contains("tabs") || source.kinds.contains("pinnedTabs");
  if (!tabs && !(arc && source.kinds.contains("bookmarks"))) {
    return;
  }
  bool read;
  if (arc) {
    const auto path = ArcFile(source);
    if (path.empty() && !tabs) {
      // The Chromium bookmarks file can exist without an Arc sidebar.
      return;
    }
    const auto contents =
        path.empty() ? std::string() : ReadImportFile(path, kMaxFileSize);
    TabList list{source, data, {}};
    read = !contents.empty() && ReadArc(contents, list);
  } else if (IsFirefox(source)) {
    read = ReadFirefoxTabs(source, data);
  } else {
    read = ReadChromiumTabs(source, data, allow_keychain);
  }
  if (read) {
    return;
  }
  for (const char* kind : {"tabs", "pinnedTabs", "bookmarks"}) {
    if (source.kinds.contains(kind) &&
        (arc || std::string_view(kind) != "bookmarks")) {
      data.errors.try_emplace(kind, arc ? "Couldn’t read the Arc sidebar."
                                        : "Couldn’t read the latest tab list.");
    }
  }
}

}  // namespace squishy_shell
