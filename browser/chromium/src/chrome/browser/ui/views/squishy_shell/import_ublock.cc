// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/squishy_shell/import_ublock.h"

#include <cstdint>
#include <map>
#include <memory>
#include <string>
#include <utility>

#include "base/containers/fixed_flat_set.h"
#include "base/files/file_enumerator.h"
#include "base/files/file_util.h"
#include "base/files/scoped_temp_dir.h"
#include "base/json/json_reader.h"
#include "base/strings/string_split.h"
#include "base/strings/string_util.h"
#include "base/strings/to_string.h"
#include "base/time/time.h"
#include "chrome/browser/ui/views/squishy_shell/import_sources.h"
#include "third_party/leveldatabase/env_chromium.h"
#include "third_party/leveldatabase/src/include/leveldb/db.h"
#include "url/gurl.h"

namespace squishy_shell {
namespace {

constexpr auto kIds = base::MakeFixedFlatSet<std::string_view>({
    "blockjmkbacgjkknlgpkjjiijinjdanf",
    "cjpalhdlnbpafiamejdnhcphjbkeiagm",
    "fkgkibajhfbepljeaefdnfnegdcjomkh",
});

// What uBlock Origin's own backup holds. Each entry is one storage key.
constexpr const char* kSettings[] = {
    "selectedFilterLists",
    "importedLists",
    "externalLists",
    "user-filters",
    "netWhitelist",
    "dynamicFilteringString",
    "urlFilteringString",
    "hostnameSwitchesString",
    "advancedUserEnabled",
    "alwaysDetachLogger",
    "autoUpdate",
    "cloudStorageEnabled",
    "collapseBlocked",
    "colorBlindFriendly",
    "contextMenuEnabled",
    "firewallPaneMinimized",
    "hyperlinkAuditingDisabled",
    "ignoreGenericCosmeticFilters",
    "largeMediaSize",
    "parseAllABPHideFilters",
    "popupPanelSections",
    "prefetchingDisabled",
    "showIconBadge",
    "suspendUntilListsAreLoaded",
    "tooltipsDisabled",
    "uiAccentCustom",
    "uiAccentCustom0",
    "uiTheme",
    "userFiltersTrusted",
    "webrtcIPAddressHidden",
};

// Filter list caches make this folder large.
constexpr int64_t kMaxBytes = 1 << 30;
constexpr int kAttempts = 3;

using Files = std::map<base::FilePath, std::pair<int64_t, base::Time>>;

std::optional<Files> List(const base::FilePath& directory) {
  Files files;
  int64_t total = 0;
  base::FileEnumerator all(directory, /*recursive=*/false,
                           base::FileEnumerator::FILES);
  for (auto path = all.Next(); !path.empty(); path = all.Next()) {
    // The lock belongs to the running browser.
    if (path.BaseName().AsUTF8Unsafe() == "LOCK") {
      continue;
    }
    if (!IsImportFile(path, /*allow_empty=*/true)) {
      return std::nullopt;
    }
    const auto info = all.GetInfo();
    total += info.GetSize();
    files[path] = {info.GetSize(), info.GetLastModifiedTime()};
  }
  if (files.empty() || total > kMaxBytes) {
    return std::nullopt;
  }
  return files;
}

bool Copy(const Files& files, const base::FilePath& to) {
  for (const auto& [path, state] : files) {
    if (!base::CopyFile(path, to.Append(path.BaseName()))) {
      return false;
    }
  }
  return true;
}

// Helium names its own two lists by key or by an address on its server.
// Neither exists in the official package.
bool IsHeliumList(std::string_view list) {
  if (list.starts_with("helium-")) {
    return true;
  }
  const GURL url(list);
  return url.is_valid() &&
         (url.DomainIs("helium.imput.net") || url.DomainIs("helium.computer"));
}

void DropHeliumLists(base::DictValue& settings) {
  for (const auto* key : {"selectedFilterLists", "importedLists"}) {
    if (auto* lists = settings.FindList(key)) {
      lists->EraseIf([](const base::Value& list) {
        return !list.is_string() || IsHeliumList(list.GetString());
      });
    }
  }
  if (const auto* external = settings.FindString("externalLists")) {
    auto lines = base::SplitString(*external, "\n", base::TRIM_WHITESPACE,
                                   base::SPLIT_WANT_NONEMPTY);
    std::erase_if(lines, [](const auto& line) { return IsHeliumList(line); });
    settings.Set("externalLists", base::JoinString(lines, "\n"));
  }
}

}  // namespace

bool IsUBlockOrigin(std::string_view extension_id) {
  return kIds.contains(extension_id);
}

std::optional<base::DictValue> ReadUBlockSettings(
    const base::FilePath& profile,
    std::string_view extension_id) {
  if (!IsUBlockOrigin(extension_id)) {
    return std::nullopt;
  }
  const auto source =
      profile.AppendASCII("Local Extension Settings").AppendASCII(extension_id);
  if (base::IsLink(source) || !base::DirectoryExists(source)) {
    return std::nullopt;
  }
  base::ScopedTempDir temp;
  if (!temp.CreateUniqueTempDir()) {
    return std::nullopt;
  }
  // A running browser can replace files while they are copied, so only a copy
  // of an unchanged folder counts.
  base::FilePath copy;
  for (int attempt = 0; attempt < kAttempts && copy.empty(); ++attempt) {
    const auto before = List(source);
    if (!before) {
      return std::nullopt;
    }
    const auto target = temp.GetPath().AppendASCII(base::ToString(attempt));
    if (base::CreateDirectory(target) && Copy(*before, target) &&
        before == List(source)) {
      copy = target;
    }
  }
  if (copy.empty()) {
    return std::nullopt;
  }

  leveldb_env::Options options;
  options.create_if_missing = false;
  options.paranoid_checks = true;
  std::unique_ptr<leveldb::DB> database;
  if (!leveldb_env::OpenDB(options, copy.AsUTF8Unsafe(), &database).ok()) {
    return std::nullopt;
  }
  base::DictValue settings;
  leveldb::ReadOptions read;
  read.verify_checksums = true;
  for (const auto* key : kSettings) {
    std::string json;
    const auto status = database->Get(read, key, &json);
    if (status.IsNotFound()) {
      continue;
    }
    auto value = status.ok()
                     ? base::JSONReader::Read(json, base::JSON_PARSE_RFC)
                     : std::nullopt;
    if (!value) {
      return std::nullopt;
    }
    settings.Set(key, std::move(*value));
  }
  DropHeliumLists(settings);
  return settings;
}

}  // namespace squishy_shell
