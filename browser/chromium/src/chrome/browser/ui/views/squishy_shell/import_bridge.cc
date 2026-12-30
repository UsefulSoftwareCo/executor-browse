// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/squishy_shell/import_bridge.h"

#include <algorithm>
#include <optional>
#include <set>
#include <utility>

#include "base/functional/bind.h"
#include "base/functional/callback_helpers.h"
#include "base/no_destructor.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/thread_pool.h"
#include "chrome/browser/executor/bundled_ublock/bundled_ublock.h"
#include "chrome/browser/extensions/webstore_install_with_prompt.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/shell_integration.h"
#include "chrome/browser/ui/views/squishy_shell/import_apply.h"
#include "chrome/browser/ui/views/squishy_shell/import_chromium.h"
#include "chrome/browser/ui/views/squishy_shell/import_cookies.h"
#include "chrome/browser/ui/views/squishy_shell/import_other.h"
#include "chrome/browser/ui/views/squishy_shell/import_review.h"
#include "chrome/browser/ui/views/squishy_shell/import_sources.h"
#include "chrome/browser/ui/views/squishy_shell/import_sql.h"
#include "chrome/browser/ui/views/squishy_shell/import_tabs.h"
#include "chrome/browser/ui/views/squishy_shell/squishy_shell_host.h"
#include "extensions/browser/extension_registry.h"
#include "extensions/browser/webstore_install_result.h"
#include "ui/gfx/native_ui_types.h"

namespace squishy_shell {
namespace {

constexpr char kUnavailable[] = "Use a regular window to import.";
constexpr char kMissing[] = "This browser profile is no longer available.";

// Chromium's normal Web Store download, policy and package checks, minus the
// confirmation: the user already chose these items in Squishy's import dialog.
// Themes and apps install like extensions. No post-install bubble per item.
class ImportInstaller final : public extensions::WebstoreInstallWithPrompt {
 public:
  ImportInstaller(const std::string& id,
                  Profile* profile,
                  gfx::NativeWindow parent,
                  Callback done)
      : WebstoreInstallWithPrompt(id, profile, parent, std::move(done)) {
    set_show_post_install_ui(false);
  }

 private:
  ~ImportInstaller() override = default;

  std::unique_ptr<extensions::InstallPromptData> CreateInstallPrompt()
      const override {
    return nullptr;
  }
};

base::DictValue Describe(const ImportSource& source) {
  base::ListValue kinds;
  for (const auto& kind : source.kinds) {
    kinds.Append(kind);
  }
  return base::DictValue()
      .Set("id", source.id)
      .Set("name", source.name)
      .Set("browser", source.browser)
      .Set("profile", source.profile)
      .Set("lastUsed", JsTime(source.last_used))
      .Set("isDefault", source.is_default)
      .Set("kinds", std::move(kinds));
}

RpcResult ListProfiles() {
  auto app = shell_integration::GetApplicationNameForScheme(
      GURL("https://example.com/"));
  base::ListValue result;
  for (const auto& source : DiscoverImportSources(base::UTF16ToUTF8(app))) {
    result.Append(Describe(source));
  }
  return Ok(std::move(result));
}

// Re-resolve on every read so a renderer can never nominate a local path.
std::optional<ImportSource> FindSource(const std::string& id) {
  for (auto& source : DiscoverImportSources()) {
    if (source.id == id) {
      return std::move(source);
    }
  }
  return std::nullopt;
}

bool OtherBrowser(const ImportSource& source) {
  return source.browser == "firefox" || source.browser == "zen" ||
         source.browser == "safari";
}

bool ReadTabs(const ImportSource& source) {
  return source.kinds.contains("tabs") || source.kinds.contains("pinnedTabs") ||
         (source.browser == "arc" && source.kinds.contains("bookmarks"));
}

RpcResult InspectProfile(std::string id) {
  auto source = FindSource(id);
  if (!source) {
    return Error(kMissing);
  }
  auto counts = OtherBrowser(*source) ? CountOtherImport(*source)
                                      : CountChromiumImport(*source);
  if (source->kinds.contains("cookies") && !counts.contains("cookies")) {
    if (auto cookies = CountImportCookies(*source)) {
      counts["cookies"] = *cookies;
    }
  }
  ImportData preview;
  if (ReadTabs(*source)) {
    // Never prompt for the source's Safe Storage key while only inspecting.
    ReadImportTabs(*source, preview, /*allow_keychain=*/false);
    if (!preview.bookmarks.empty()) {
      counts["bookmarks"] +=
          static_cast<int>(CollectBookmarks(preview.bookmarks, nullptr));
    }
    for (const auto* kind : {"tabs", "pinnedTabs"}) {
      if (!preview.errors.contains(kind)) {
        counts[kind] = std::ranges::count(
            preview.tabs, kind == std::string_view("pinnedTabs"),
            &ImportTab::pinned);
      }
    }
  }
  base::ListValue result;
  for (const auto& kind : source->kinds) {
    base::DictValue row;
    row.Set("kind", kind);
    if (auto it = counts.find(kind); it != counts.end()) {
      int omitted = preview.omitted[kind];
      row.Set("count", it->second + omitted);
      if (omitted) {
        row.Set("omitted", omitted);
      }
    }
    result.Append(std::move(row));
  }
  return Ok(std::move(result));
}

std::optional<std::pair<ImportSource, ImportData>> ReadSelected(
    std::string id,
    std::set<std::string> kinds) {
  auto source = FindSource(id);
  if (!source) {
    return std::nullopt;
  }
  ImportData data;
  for (const auto& kind : kinds) {
    if (!source->kinds.contains(kind)) {
      data.errors[kind] =
          "This category is no longer available. Check the source browser and "
          "retry.";
    }
  }
  std::erase_if(source->kinds,
                [&](const auto& kind) { return !kinds.contains(kind); });
  if (ReadTabs(*source)) {
    ReadImportTabs(*source, data, /*allow_keychain=*/true);
  }
  if (OtherBrowser(*source)) {
    ReadOtherImport(*source, data);
    // ReadChromiumImport reads cookies itself. Firefox and Zen cookies come
    // from cookies.sqlite unless the other-browser reader already did so.
    if (source->kinds.contains("cookies") && data.cookies.empty() &&
        !data.errors.contains("cookies")) {
      ReadImportCookies(*source, data);
    }
  } else {
    ReadChromiumImport(*source, data);
  }
  source->kinds = std::move(kinds);
  return std::make_pair(std::move(*source), std::move(data));
}

// Shared by all shell windows on the UI sequence. A scoped release also
// covers closing the initiating window while the profile is being read.
std::set<base::FilePath>& ActiveImports() {
  static base::NoDestructor<std::set<base::FilePath>> active;
  return *active;
}

struct ExtensionResults {
  base::ListValue store;
  base::ListValue left_out;
  // What became of uBlock Origin's settings: "imported", "none" or "failed".
  // Empty if the source doesn't have it.
  std::string ublock;
  bool ublock_off = false;
};

void Finish(RpcCallback callback,
            ImportSource source,
            std::map<std::string, std::string> errors,
            std::map<std::string, int> omitted,
            base::ListValue tabs,
            ExtensionResults extensions,
            ImportOutcome outcome) {
  base::ListValue items;
  errors.merge(outcome.errors);
  outcome.imported["extensions"] = static_cast<int>(extensions.store.size());
  for (const auto& kind : source.kinds) {
    base::DictValue row;
    row.Set("kind", kind);
    row.Set("imported", outcome.imported[kind]);
    row.Set("skipped", outcome.skipped[kind]);
    if (omitted[kind]) {
      row.Set("omitted", omitted[kind]);
    }
    if (auto it = errors.find(kind); it != errors.end()) {
      row.Set("error", it->second);
    }
    items.Append(std::move(row));
  }
  auto result = base::DictValue()
                    .Set("source", Describe(source))
                    .Set("tabs", std::move(tabs))
                    .Set("extensions", std::move(extensions.store))
                    .Set("leftOut", std::move(extensions.left_out))
                    .Set("items", std::move(items));
  if (!extensions.ublock.empty()) {
    result.Set("ublock", std::move(extensions.ublock));
    result.Set("ublockOff", extensions.ublock_off);
  }
  std::move(callback).Run(Ok(std::move(result)));
}

}  // namespace

ImportBridge::ImportBridge(SquishyShellHost& host) : host_(host) {}
ImportBridge::~ImportBridge() = default;

void ImportBridge::RegisterMethods(MethodTable& methods) {
  methods.Add(
      "browserImport.list",
      base::BindRepeating(&ImportBridge::List, weak_factory_.GetWeakPtr()));
  methods.Add(
      "browserImport.inspect",
      base::BindRepeating(&ImportBridge::Inspect, weak_factory_.GetWeakPtr()));
  methods.Add(
      "browserImport.run",
      base::BindRepeating(&ImportBridge::Run, weak_factory_.GetWeakPtr()));
  methods.Add("browserImport.reviewExtensions",
              base::BindRepeating(&ImportBridge::ReviewExtensions,
                                  weak_factory_.GetWeakPtr()));
  methods.Add("browserImport.installExtension",
              base::BindRepeating(&ImportBridge::InstallExtension,
                                  weak_factory_.GetWeakPtr()));
}

// Any shell in a regular window may import, including custom shells.
bool ImportBridge::Available() const {
  return host_->profile()->IsRegularProfile();
}

void ImportBridge::List(const base::DictValue&, RpcCallback callback) {
  if (!Available()) {
    std::move(callback).Run(Error(kUnavailable));
    return;
  }
  base::ThreadPool::PostTaskAndReplyWithResult(
      FROM_HERE, {base::MayBlock(), base::TaskPriority::USER_VISIBLE},
      base::BindOnce(&ListProfiles), std::move(callback));
}

void ImportBridge::Inspect(const base::DictValue& params,
                           RpcCallback callback) {
  const auto* id = params.FindString("id");
  if (!Available() || !id || id->size() != 64) {
    std::move(callback).Run(Error(kUnavailable));
    return;
  }
  base::ThreadPool::PostTaskAndReplyWithResult(
      FROM_HERE, {base::MayBlock(), base::TaskPriority::USER_VISIBLE},
      base::BindOnce(&InspectProfile, *id), std::move(callback));
}

void ImportBridge::Run(const base::DictValue& params, RpcCallback callback) {
  const auto* id = params.FindString("id");
  const auto* selected = params.FindList("kinds");
  if (!Available() || !id || id->size() != 64 || !selected ||
      selected->empty() || selected->size() > 7) {
    std::move(callback).Run(Error("Invalid import request"));
    return;
  }
  static constexpr std::string_view allowed[] = {
      "bookmarks",  "history",   "tabs",   "pinnedTabs",
      "extensions", "addresses", "cookies"};
  std::set<std::string> kinds;
  for (const auto& kind : *selected) {
    if (!kind.is_string() ||
        !std::ranges::contains(allowed, kind.GetString()) ||
        !kinds.insert(kind.GetString()).second) {
      std::move(callback).Run(Error("Invalid category"));
      return;
    }
  }
  const auto path = host_->profile()->GetPath();
  if (!ActiveImports().insert(path).second) {
    std::move(callback).Run(Error("Another import is in progress"));
    return;
  }
  if (kinds.contains("extensions")) {
    offered_extensions_.clear();
  }
  auto guard = base::ScopedClosureRunner(base::BindOnce(
      [](base::FilePath key) { ActiveImports().erase(key); }, path));
  auto reply = base::BindOnce(
      [](base::ScopedClosureRunner lock, RpcCallback cb, RpcResult result) {
        lock.RunAndReset();
        std::move(cb).Run(std::move(result));
      },
      std::move(guard), std::move(callback));
  base::ThreadPool::PostTaskAndReplyWithResult(
      FROM_HERE, {base::MayBlock(), base::TaskPriority::USER_VISIBLE},
      base::BindOnce(&ReadSelected, *id, std::move(kinds)),
      base::BindOnce(&ImportBridge::Apply, weak_factory_.GetWeakPtr(),
                     std::move(reply)));
}

void ImportBridge::ReviewExtensions(const base::DictValue&,
                                    RpcCallback callback) {
  std::move(callback).Run(Available() ? ReviewImportExtensions()
                                      : Error(kUnavailable));
}

// Each extension installs on its own. A cancelled or failed item never
// affects the others.
void ImportBridge::InstallExtension(const base::DictValue& params,
                                    RpcCallback callback) {
  const auto* id = params.FindString("extensionId");
  if (!Available() || !id || !offered_extensions_.contains(*id)) {
    std::move(callback).Run(Error("Extension unavailable for this import"));
    return;
  }
  auto* profile = host_->profile();
  if (extensions::ExtensionRegistry::Get(profile)->GetInstalledExtension(*id)) {
    std::move(callback).Run(Ok(base::Value("installed")));
    return;
  }
  auto done = base::BindOnce(
      [](base::WeakPtr<ImportBridge> self, RpcCallback cb, bool success,
         const std::string&, extensions::webstore_install::Result result) {
        if (!self) {
          return;
        }
        const char* status = "failed";
        if (success) {
          status = "installed";
        } else if (result == extensions::webstore_install::USER_CANCELLED) {
          status = "skipped";
        }
        std::move(cb).Run(Ok(base::Value(status)));
      },
      weak_factory_.GetWeakPtr(), std::move(callback));
  // Without a parent window the install also finishes if this window closes.
  base::MakeRefCounted<ImportInstaller>(*id, profile, gfx::NativeWindow(),
                                        std::move(done))
      ->BeginInstall();
}

void ImportBridge::Apply(
    RpcCallback callback,
    std::optional<std::pair<ImportSource, ImportData>> selection) {
  if (!selection || !Available()) {
    std::move(callback).Run(Error(kMissing));
    return;
  }
  auto& [source, data] = *selection;
  base::ListValue tabs;
  ExtensionResults extensions;
  for (const auto& tab : data.tabs) {
    if (source.kinds.contains(tab.pinned ? "pinnedTabs" : "tabs") &&
        tab.url.SchemeIsHTTPOrHTTPS()) {
      tabs.Append(base::DictValue()
                      .Set("url", tab.url.spec())
                      .Set("title", tab.title)
                      .Set("pinned", tab.pinned)
                      .Set("space", tab.space));
    }
  }
  if (source.kinds.contains("extensions")) {
    auto* registry = extensions::ExtensionRegistry::Get(host_->profile());
    for (const auto& extension : data.extensions) {
      offered_extensions_.insert(extension.id);
      const bool installed =
          registry->GetInstalledExtension(extension.id) != nullptr;
      extensions.store.Append(base::DictValue()
                                  .Set("id", extension.id)
                                  .Set("name", extension.name)
                                  .Set("disabled", extension.disabled)
                                  .Set("installed", installed));
    }
    for (const auto& extension : data.left_out) {
      // One the person has added here since is no longer missing.
      if (registry->GetInstalledExtension(extension.id)) {
        continue;
      }
      extensions.left_out.Append(base::DictValue()
                                     .Set("id", extension.id)
                                     .Set("name", extension.name)
                                     .Set("reason", extension.reason)
                                     .Set("disabled", extension.disabled));
    }
  }
  const bool has_ublock = data.has_ublock;
  extensions.ublock_off = data.ublock_off;
  if (data.ublock_off) {
    bundled_ublock::TurnOff(host_->profile());
  }
  auto settings = std::move(data.ublock);
  auto apply = base::BindOnce(
      [](base::WeakPtr<ImportBridge> self, RpcCallback cb, ImportSource from,
         ImportData read, base::ListValue open, ExtensionResults found,
         std::string ublock) {
        if (!self) {
          return;
        }
        found.ublock = std::move(ublock);
        auto done = base::BindOnce(
            &Finish, std::move(cb), std::move(from), std::move(read.errors),
            std::move(read.omitted), std::move(open), std::move(found));
        ApplyImport(self->host_->profile(), std::move(read), std::move(done));
      },
      weak_factory_.GetWeakPtr(), std::move(callback), std::move(source),
      std::move(data), std::move(tabs), std::move(extensions));
  if (!has_ublock) {
    std::move(apply).Run("");
  } else if (!settings) {
    std::move(apply).Run("failed");
  } else if (settings->empty()) {
    std::move(apply).Run("none");
  } else {
    bundled_ublock::ImportSettings(
        host_->profile(), std::move(*settings),
        base::BindOnce([](bool saved) -> std::string {
          return saved ? "imported" : "failed";
        }).Then(std::move(apply)));
  }
}

}  // namespace squishy_shell
