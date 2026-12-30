// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/squishy_shell/import_sources.h"

#include <algorithm>
#include <map>
#include <optional>
#include <set>
#include <string>
#include <tuple>
#include <utility>

#include "base/containers/span.h"
#include "base/files/file.h"
#include "base/files/file_enumerator.h"
#include "base/files/file_util.h"
#include "base/json/json_reader.h"
#include "base/path_service.h"
#include "base/strings/strcat.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_util.h"
#include "base/values.h"
#include "build/build_config.h"
#include "chrome/browser/ui/views/squishy_shell/import_cookies.h"
#include "chrome/browser/ui/views/squishy_shell/import_tabs.h"
#include "chrome/common/ini_parser.h"
#include "crypto/hash.h"

#if BUILDFLAG(IS_POSIX)
#include <sys/stat.h>
#endif
#if BUILDFLAG(IS_LINUX)
#include "base/environment.h"
#include "base/nix/xdg_util.h"
#endif

namespace squishy_shell {
namespace {

using base::FilePath;
using import_sources_internal::BrowserRoot;

// Profiles and user data directories may be symlinked (dotfile managers,
// moved home directories, external volumes). Only the final file component of
// a source file must not be a link; see FileActivity.
bool LocalPath(const FilePath& path) {
  return path.IsAbsolute() && !path.IsNetwork() && !path.ReferencesParent();
}

bool Directory(const FilePath& path) {
  return LocalPath(path) && base::DirectoryExists(path) &&
         base::PathIsReadable(path);
}

std::optional<base::Time> FileActivity(const FilePath& path,
                                       bool allow_empty = false) {
  if (!LocalPath(path)) {
    return std::nullopt;
  }
  base::File::Info info;
#if BUILDFLAG(IS_POSIX)
  base::stat_wrapper_t st;
  if (base::File::Lstat(path, &st) != 0 || !S_ISREG(st.st_mode)) {
    return std::nullopt;
  }
  info.FromStat(st);
#else
  if (!base::GetFileInfo(path, &info) || info.is_directory) {
    return std::nullopt;
  }
#endif
  if (info.size < (allow_empty ? 0 : 1) || !base::PathIsReadable(path)) {
    return std::nullopt;
  }
  return info.last_modified;
}

bool IsDefault(std::string_view app, const BrowserRoot& root) {
  app = base::RemoveSuffix(app, ".app", base::CompareCase::INSENSITIVE_ASCII)
            .value_or(app);
  return base::EqualsCaseInsensitiveASCII(app, root.name) ||
         base::EqualsCaseInsensitiveASCII(app, root.browser) ||
         (root.browser == "chrome" &&
          base::EqualsCaseInsensitiveASCII(app, "Google Chrome")) ||
         (root.browser == "brave" &&
          base::EqualsCaseInsensitiveASCII(app, "Brave Browser")) ||
         (root.browser == "edge" &&
          base::EqualsCaseInsensitiveASCII(app, "Microsoft Edge")) ||
         (root.browser == "firefox" &&
          base::EqualsCaseInsensitiveASCII(app, "Mozilla Firefox")) ||
         (root.browser == "zen" &&
          base::EqualsCaseInsensitiveASCII(app, "Zen Browser"));
}

std::string DisplayName(const std::string* label, std::string fallback) {
  if (label && !label->empty() && label->size() <= 256 &&
      !label->contains('\0') &&
      label->find_first_of("/\\\r\n") == std::string::npos) {
    return *label;
  }
  return fallback;
}

void DetectKinds(ImportSource& source) {
  auto has = [&](std::string_view filename) {
    auto modified = FileActivity(source.path.AppendASCII(filename));
    if (modified) {
      source.last_used = std::max(source.last_used, *modified);
    }
    return modified.has_value();
  };
  if (source.browser == "safari") {
    if (has("Bookmarks.plist")) {
      source.kinds.insert("bookmarks");
    }
    if (has("History.db")) {
      source.kinds.insert("history");
    }
  } else if (source.browser == "firefox" || source.browser == "zen") {
    if (has("places.sqlite")) {
      source.kinds.insert({"bookmarks", "history"});
    }
    if (has("autofill-profiles.json")) {
      source.kinds.insert("addresses");
    }
    if (!FindCookieDatabase(source).empty()) {
      source.kinds.insert("cookies");
    }
    if (HasImportTabs(source)) {
      source.kinds.insert({"tabs", "pinnedTabs"});
    }
  } else {
    if (has("Bookmarks") || has("AccountBookmarks")) {
      source.kinds.insert("bookmarks");
    }
    if (has("History")) {
      source.kinds.insert("history");
    }
    if (has("Web Data")) {
      source.kinds.insert("addresses");
    }
    if (!FindCookieDatabase(source).empty()) {
      source.kinds.insert("cookies");
    }
    // A built-in or unpacked extension has settings but no installed files.
    if ((Directory(source.path.AppendASCII("Extensions")) ||
         Directory(source.path.AppendASCII("Local Extension Settings"))) &&
        (has("Preferences") || has("Secure Preferences"))) {
      source.kinds.insert("extensions");
    }
    if (HasImportTabs(source)) {
      source.kinds.insert({"tabs", "pinnedTabs"});
      if (source.browser == "arc") {
        source.kinds.insert("bookmarks");
      }
    }
  }
}

// Only names from real directory entries can become paths. Neither the
// profiles.ini Path field nor a Local State key is ever appended to a path.
void DiscoverProfiles(const BrowserRoot& root,
                      bool is_default,
                      std::vector<ImportSource>& results) {
  if (!Directory(root.directory)) {
    return;
  }

  auto add = [&](const FilePath& path, std::string profile,
                 base::Time last_used) {
    ImportSource source;
    source.id = base::HexEncodeLower(crypto::hash::Sha256(
        base::StrCat({root.browser, ":", path.AsUTF8Unsafe()})));
    source.name = root.name;
    source.browser = root.browser;
    source.profile = std::move(profile);
    source.path = path;
    source.is_default = is_default;
    source.last_used = last_used;
    DetectKinds(source);
    if (!source.kinds.empty()) {
      if (source.last_used.is_null()) {
        base::File::Info info;
        if (base::GetFileInfo(path, &info)) {
          source.last_used = info.last_modified;
        }
      }
      results.push_back(std::move(source));
    }
  };

  if (root.browser == "safari") {
    add(root.directory, "Default", {});
    return;
  }

  if (root.browser == "firefox" || root.browser == "zen") {
    DictionaryValueINIParser parser;
    parser.Parse(
        ReadImportFile(root.directory.AppendASCII("profiles.ini"), 512 * 1024));
    std::map<FilePath, std::string> names;
    for (const auto [section, fields] : parser.root()) {
      if (!section.starts_with("Profile") || !fields.is_dict()) {
        continue;
      }
      const auto& entry = fields.GetDict();
      const auto* path = entry.FindString("Path");
      const auto* relative = entry.FindString("IsRelative");
      if (path && relative && *relative == "1" &&
          path->find('\0') == std::string::npos) {
        names.emplace(FilePath::FromUTF8Unsafe(*path).NormalizePathSeparators(),
                      DisplayName(entry.FindString("Name"), "Default"));
      }
    }
    for (const auto& dir :
         {root.directory, root.directory.AppendASCII("Profiles")}) {
      if (!Directory(dir)) {
        continue;
      }
      base::FileEnumerator dirs(dir, false, base::FileEnumerator::NAMES_ONLY);
      for (auto path = dirs.Next(); !path.empty(); path = dirs.Next()) {
        FilePath relative;
        if (!root.directory.AppendRelativePath(path, &relative)) {
          continue;
        }
        auto name = names.find(relative);
        if (name != names.end() && Directory(path)) {
          add(path, name->second, {});
        }
      }
    }
    return;
  }

  auto state = base::JSONReader::ReadDict(
      ReadImportFile(root.directory.AppendASCII("Local State"),
                     16 * 1024 * 1024),
      base::JSON_PARSE_RFC);
  const auto* profiles =
      state ? state->FindDictByDottedPath("profile.info_cache") : nullptr;
  base::FileEnumerator dirs(root.directory, false,
                            base::FileEnumerator::NAMES_ONLY);
  for (auto path = dirs.Next(); !path.empty(); path = dirs.Next()) {
    const auto leaf = path.BaseName().AsUTF8Unsafe();
    if (leaf == "Guest Profile" || leaf == "System Profile") {
      continue;
    }
    const auto* metadata = profiles ? profiles->FindDict(leaf) : nullptr;
    const bool standard_name =
        leaf == "Default" ||
        (leaf.starts_with("Profile ") && leaf.size() > 8 &&
         base::ContainsOnlyChars(std::string_view(leaf).substr(8),
                                 "0123456789"));
    if ((!standard_name && !metadata) ||
        (metadata && metadata->FindBool("is_ephemeral").value_or(false)) ||
        !Directory(path)) {
      continue;
    }
    auto profile =
        DisplayName(metadata ? metadata->FindString("name") : nullptr,
                    standard_name ? leaf : "Profile");
    auto active = metadata ? metadata->FindDouble("active_time") : std::nullopt;
    base::Time last_used;
    if (active && *active > 0 &&
        *active <= base::Time::Now().InSecondsFSinceUnixEpoch()) {
      last_used = base::Time::FromSecondsSinceUnixEpoch(*active);
    }
    add(path, std::move(profile), last_used);
  }
}

}  // namespace

bool IsImportFile(const FilePath& path, bool allow_empty) {
  return FileActivity(path, allow_empty).has_value();
}

std::string ReadImportFile(const FilePath& path, int64_t limit) {
  if (!IsImportFile(path)) {
    return {};
  }
  uint32_t flags = base::File::FLAG_OPEN | base::File::FLAG_READ;
#if BUILDFLAG(IS_POSIX)
  flags |= base::File::FLAG_NO_FOLLOW;
#endif
  base::File file(path, flags);
  int64_t size = file.IsValid() ? file.GetLength() : -1;
  if (size <= 0 || size > limit) {
    return {};
  }
  std::string contents(static_cast<size_t>(size), '\0');
  if (!file.ReadAtCurrentPosAndCheck(base::as_writable_byte_span(contents))) {
    return {};
  }
  return contents;
}

std::vector<ImportSource> import_sources_internal::DiscoverInRoots(
    const std::vector<BrowserRoot>& roots,
    std::string_view default_app) {
  std::vector<ImportSource> sources;
  for (const auto& root : roots) {
    DiscoverProfiles(root, IsDefault(default_app, root), sources);
  }
  // Two candidate roots can be links to one directory (e.g. Helium's legacy
  // and current folder names). List each real profile once.
  std::set<FilePath> seen;
  std::erase_if(sources, [&](const ImportSource& source) {
    auto real = base::MakeAbsoluteFilePath(source.path);
    return !seen.insert(real.empty() ? source.path : real).second;
  });
  std::ranges::sort(sources, [](const auto& a, const auto& b) {
    if (a.last_used != b.last_used) {
      return a.last_used > b.last_used;
    }
    return std::tie(a.name, a.profile, a.id) <
           std::tie(b.name, b.profile, b.id);
  });
  return sources;
}

std::vector<ImportSource> DiscoverImportSources(std::string_view default_app) {
  std::vector<BrowserRoot> roots;
  auto add = [&](const FilePath& base, std::string_view id,
                 std::string_view name, std::string_view folder) {
    if (!base.empty()) {
      roots.push_back(
          {id, name, base.AppendASCII(folder).NormalizePathSeparators()});
    }
  };
#if BUILDFLAG(IS_MAC)
  FilePath app;
  if (base::PathService::Get(base::DIR_APP_DATA, &app)) {
    add(app, "chrome", "Chrome", "Google/Chrome");
    add(app, "chromium", "Chromium", "Chromium");
    add(app, "brave", "Brave", "BraveSoftware/Brave-Browser");
    add(app, "edge", "Edge", "Microsoft Edge");
    add(app, "vivaldi", "Vivaldi", "Vivaldi");
    add(app, "arc", "Arc", "Arc/User Data");
    add(app, "dia", "Dia", "Dia/User Data");
    add(app, "helium", "Helium", "Helium");
    add(app, "helium", "Helium", "net.imput.helium");
    add(app, "executor", "Executor Browser", "sh.executor.browser");
    add(app, "executor", "Executor Browser", "Executor Browser");
    add(app, "aside", "Aside", "Aside");
    add(app, "firefox", "Firefox", "Firefox");
    add(app, "zen", "Zen", "zen");
    add(app.DirName(), "safari", "Safari", "Safari");
  }
#elif BUILDFLAG(IS_WIN)
  FilePath local, roaming;
  base::PathService::Get(base::DIR_LOCAL_APP_DATA, &local);
  base::PathService::Get(base::DIR_ROAMING_APP_DATA, &roaming);
  add(local, "chrome", "Chrome", "Google/Chrome/User Data");
  add(local, "chromium", "Chromium", "Chromium/User Data");
  add(local, "brave", "Brave", "BraveSoftware/Brave-Browser/User Data");
  add(local, "edge", "Edge", "Microsoft/Edge/User Data");
  add(local, "vivaldi", "Vivaldi", "Vivaldi/User Data");
  add(local, "helium", "Helium", "Helium/User Data");
  add(local, "executor", "Executor Browser", "sh.executor.browser");
  add(local, "executor", "Executor Browser", "sh.executor.browser/User Data");
  add(local, "executor", "Executor Browser", "Executor Browser/User Data");
  add(local, "executor", "Executor Browser", "Executor Browser");
  add(local, "aside", "Aside", "Aside/User Data");
  add(local, "arc", "Arc", "Arc/User Data");
  add(local, "dia", "Dia", "Dia/User Data");
  add(local, "arc", "Arc",
      "Packages/TheBrowserCompany.Arc_ttt1ap7aakyb4/LocalCache/Local/Arc/User "
      "Data");
  add(local, "dia", "Dia",
      "Packages/TheBrowserCompany.Dia_ttt1ap7aakyb4/LocalCache/Local/Dia/User "
      "Data");
  add(roaming, "firefox", "Firefox", "Mozilla/Firefox");
  add(roaming, "zen", "Zen", "zen");
#else
  auto env = base::Environment::Create();
  const auto config = base::nix::GetXDGDirectory(
      env.get(), base::nix::kXdgConfigHomeEnvVar, base::nix::kDotConfigDir);
  add(config, "chrome", "Chrome", "google-chrome");
  add(config, "chromium", "Chromium", "chromium");
  add(config, "brave", "Brave", "BraveSoftware/Brave-Browser");
  add(config, "edge", "Edge", "microsoft-edge");
  add(config, "vivaldi", "Vivaldi", "vivaldi");
  add(config, "helium", "Helium", "helium");
  add(config, "helium", "Helium", "net.imput.helium");
  add(config, "executor", "Executor Browser", "sh.executor.browser");
  add(config, "executor", "Executor Browser", "executor-browser");
  add(config, "aside", "Aside", "Aside");
  add(config, "arc", "Arc", "arc");
  add(config, "dia", "Dia", "dia");
  add(config, "firefox", "Firefox", "mozilla/firefox");
  FilePath home;
  if (base::PathService::Get(base::DIR_HOME, &home)) {
    add(home, "firefox", "Firefox", ".mozilla/firefox");
    add(home, "firefox", "Firefox", "snap/firefox/common/.mozilla/firefox");
    add(home, "firefox", "Firefox",
        ".var/app/org.mozilla.firefox/.mozilla/firefox");
    add(home, "zen", "Zen", ".zen");
    add(home, "zen", "Zen", ".var/app/app.zen_browser.zen/.zen");
    add(home, "chromium", "Chromium", "snap/chromium/common/chromium");
    add(home, "chromium", "Chromium",
        ".var/app/org.chromium.Chromium/config/chromium");
    add(home, "chrome", "Chrome",
        ".var/app/com.google.Chrome/config/google-chrome");
    add(home, "brave", "Brave",
        ".var/app/com.brave.Browser/config/BraveSoftware/Brave-Browser");
  }
#endif
  return import_sources_internal::DiscoverInRoots(roots, default_app);
}

}  // namespace squishy_shell
