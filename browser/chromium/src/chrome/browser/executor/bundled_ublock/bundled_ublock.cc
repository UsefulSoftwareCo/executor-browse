// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "chrome/browser/executor/bundled_ublock/bundled_ublock.h"

#include <algorithm>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "base/command_line.h"
#include "base/containers/fixed_flat_set.h"
#include "base/files/file_path.h"
#include "base/files/file_util.h"
#include "base/functional/bind.h"
#include "base/logging.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/scoped_refptr.h"
#include "base/memory/weak_ptr.h"
#include "base/one_shot_event.h"
#include "base/path_service.h"
#include "base/supports_user_data.h"
#include "base/task/sequenced_task_runner.h"
#include "base/task/thread_pool.h"
#include "base/values.h"
#include "build/build_config.h"
#include "chrome/browser/browser_process.h"
#include "chrome/browser/executor/bundled_ublock/ublock_details.h"
#include "chrome/browser/executor/bundled_ublock/ublock_settings.h"
#include "chrome/browser/profiles/profile.h"
#include "components/crx_file/crx_verifier.h"
#include "components/value_store/value_store.h"
#include "components/value_store/value_store_factory_impl.h"
#include "extensions/browser/api/storage/backend_task_runner.h"
#include "extensions/browser/api/storage/settings_namespace.h"
#include "extensions/browser/api/storage/storage_area_namespace.h"
#include "extensions/browser/api/storage/storage_frontend.h"
#include "extensions/browser/api/storage/value_store_util.h"
#include "extensions/browser/crx_file_info.h"
#include "extensions/browser/crx_installer.h"
#include "extensions/browser/disable_reason.h"
#include "extensions/browser/extension_prefs.h"
#include "extensions/browser/extension_registrar.h"
#include "extensions/browser/extension_registry.h"
#include "extensions/browser/extension_system.h"
#include "extensions/browser/management_policy.h"
#include "extensions/common/extension.h"
#include "extensions/common/extension_set.h"
#include "extensions/common/mojom/manifest.mojom-shared.h"
#if BUILDFLAG(IS_MAC)
#include "base/apple/bundle_locations.h"
#endif

namespace bundled_ublock {
namespace {

constexpr char kUserDataKey[] = "executor-bundled-ublock";

// Two blockers undo each other's work, so ours starts switched off when one of
// these is already on.
constexpr auto kOtherBlockers = base::MakeFixedFlatSet<std::string_view>({
    "bgnkhhnnamicmpeenaelnjfhikgbkllg",  // AdGuard
    "cfhdojbkjhnklbpkdaibdccddilifddb",  // Adblock Plus
    "cjpalhdlnbpafiamejdnhcphjbkeiagm",  // uBlock Origin, Chrome Web Store
    "ddkjiahejlhfcafbddmgiahcphecmpfh",  // uBlock Origin Lite
    "gighmmpiobklfepjocnamgkkbiglidom",  // AdBlock
    "mlomiejdfkolichcflejclcbmpeaniij",  // Ghostery
});

bool IsWanted() {
  const auto& command_line = *base::CommandLine::ForCurrentProcess();
  if (command_line.HasSwitch(kSwitch)) {
    return command_line.GetSwitchValueASCII(kSwitch) == "on";
  }
  // `sq` starts agents' browsers with squishy-no-sidecar, also visible ones.
  return !command_line.HasSwitch("headless") &&
         !command_line.HasSwitch("squishy-no-sidecar");
}

base::FilePath PackageDir() {
#if BUILDFLAG(IS_MAC)
  return base::apple::OuterBundlePath().AppendASCII(
      "Contents/Resources/ublock");
#else
  return base::PathService::CheckedGet(base::DIR_EXE)
      .AppendASCII("resources")
      .AppendASCII("ublock");
#endif
}

// Chooses the filter lists before uBlock Origin first starts. Settings that
// are already there stay as they are.
void ChooseLists(const base::FilePath& profile_path,
                 std::vector<std::string> lists) {
  using extensions::value_store_util::ModelType;
  auto factory =
      base::MakeRefCounted<value_store::ValueStoreFactoryImpl>(profile_path);
  if (extensions::value_store_util::HasValueStore(
          extensions::settings_namespace::LOCAL, ModelType::EXTENSION,
          kExtensionId, factory)) {
    return;
  }
  base::ListValue selected;
  selected.Append("user-filters");
  for (auto& list : lists) {
    selected.Append(std::move(list));
  }
  auto store = extensions::value_store_util::CreateSettingsStore(
      extensions::settings_namespace::LOCAL, ModelType::EXTENSION, kExtensionId,
      factory);
  if (!store
           ->Set(value_store::ValueStore::DEFAULTS, "selectedFilterLists",
                 base::Value(std::move(selected)))
           .status()
           .ok()) {
    // uBlock Origin then starts with its own, shorter selection.
    LOG(ERROR) << "Could not choose uBlock Origin's filter lists";
  }
}

class Keeper : public base::SupportsUserData::Data,
               public extensions::ManagementPolicy::Provider {
 public:
  explicit Keeper(Profile* profile) : profile_(profile) {}
  Keeper(const Keeper&) = delete;
  Keeper& operator=(const Keeper&) = delete;
  // The profile's services, and the policy with them, are gone by now.
  ~Keeper() override = default;

  void Start() {
    auto* system = extensions::ExtensionSystem::Get(profile_);
    system->management_policy()->RegisterProvider(this);
    system->ready().Post(FROM_HERE, base::BindOnce(&Keeper::ReadDetails,
                                                   weak_factory_.GetWeakPtr()));
  }

  void ImportSettings(base::DictValue settings,
                      base::OnceCallback<void(bool)> done) {
    scoped_refptr<const extensions::Extension> extension =
        extensions::ExtensionRegistry::Get(profile_)->GetInstalledExtension(
            kExtensionId);
    if (!extension) {
      // Still installing, or the package is missing.
      std::move(done).Run(false);
      return;
    }
    std::vector<std::string> keys;
    for (const auto [key, value] : settings) {
      keys.push_back(key);
    }
    auto* storage = extensions::StorageFrontend::Get(profile_);
    storage->GetValues(
        extension, extensions::StorageAreaNamespace::kLocal, std::move(keys),
        base::BindOnce(&Keeper::Merge, weak_factory_.GetWeakPtr(), extension,
                       std::move(settings), std::move(done)));
  }

  void TurnOff() {
    if (!extensions::ExtensionRegistry::Get(profile_)->GetInstalledExtension(
            kExtensionId)) {
      starts_off_ = true;  // Still installing.
      return;
    }
    extensions::ExtensionRegistrar::Get(profile_)->DisableExtension(
        kExtensionId, {extensions::disable_reason::DISABLE_USER_ACTION});
  }

  // extensions::ManagementPolicy::Provider:
  std::string GetDebugPolicyProviderName() const override {
    return "Executor Browse's bundled uBlock Origin";
  }
  bool MustRemainInstalled(const extensions::Extension* extension,
                           std::u16string* error) const override {
    if (extension->id() != kExtensionId) {
      return false;
    }
    if (error) {
      *error =
          u"uBlock Origin is part of Executor Browse. Turn it off instead.";
    }
    return true;
  }

 private:
  void ReadDetails() {
    base::ThreadPool::PostTaskAndReplyWithResult(
        FROM_HERE, {base::MayBlock(), base::TaskPriority::USER_VISIBLE},
        base::BindOnce([]() -> std::optional<Details> {
          std::string json;
          if (!base::ReadFileToStringWithMaxSize(
                  PackageDir().AppendASCII("ublock.json"), &json, 1 << 20)) {
            return std::nullopt;
          }
          return ParseDetails(json);
        }),
        base::BindOnce(&Keeper::Compare, weak_factory_.GetWeakPtr()));
  }

  void Merge(scoped_refptr<const extensions::Extension> extension,
             base::DictValue settings,
             base::OnceCallback<void(bool)> done,
             extensions::StorageFrontend::GetResult current) {
    if (!current.status.success || !current.data) {
      std::move(done).Run(false);
      return;
    }
    auto changes = MergeSettings(*current.data, settings, default_lists_);
    if (changes.empty()) {
      std::move(done).Run(true);
      return;
    }
    extensions::StorageFrontend::Get(profile_)->Set(
        extension, extensions::StorageAreaNamespace::kLocal, std::move(changes),
        base::BindOnce(&Keeper::Reload, weak_factory_.GetWeakPtr(),
                       std::move(done)));
  }

  void Reload(base::OnceCallback<void(bool)> done,
              extensions::StorageFrontend::ResultStatus result) {
    if (result.success && extensions::ExtensionRegistry::Get(profile_)
                              ->enabled_extensions()
                              .Contains(kExtensionId)) {
      extensions::ExtensionRegistrar::Get(profile_)->ReloadExtension(
          kExtensionId);
    }
    std::move(done).Run(result.success);
  }

  void Compare(std::optional<Details> details) {
    if (!details) {
      // A development build has no package.
      LOG(WARNING) << "This browser has no uBlock Origin package";
      return;
    }
    default_lists_ =
        ListsForLocale(*details, g_browser_process->GetApplicationLocale());
    const auto* installed =
        extensions::ExtensionRegistry::Get(profile_)->GetInstalledExtension(
            kExtensionId);
    if (installed) {
      if (installed->version() < details->version) {
        Install(/*first=*/false);
      }
      return;
    }
    extensions::GetBackendTaskRunner()->PostTaskAndReply(
        FROM_HERE,
        base::BindOnce(&ChooseLists, profile_->GetPath(), default_lists_),
        base::BindOnce(&Keeper::Install, weak_factory_.GetWeakPtr(),
                       /*first=*/true));
  }

  void Install(bool first) {
    if (first) {
      auto* prefs = extensions::ExtensionPrefs::Get(profile_);
      prefs->SetIsIncognitoEnabled(kExtensionId, true);
      auto pinned = prefs->GetPinnedExtensions();
      if (!std::ranges::contains(pinned, kExtensionId)) {
        pinned.push_back(kExtensionId);
        prefs->SetPinnedExtensions(pinned);
      }
    }
    extensions::CRXFileInfo file(PackageDir().AppendASCII("ublock.crx"),
                                 crx_file::VerifierFormat::CRX3);
    file.extension_id = kExtensionId;
    auto installer = extensions::CrxInstaller::CreateSilent(profile_);
    // Not marked as installed by default: Chromium unpacks those at the lowest
    // priority, which can take minutes on a busy computer, and grants whatever
    // new permissions an update asks for.
    installer->set_install_source(
        extensions::mojom::ManifestLocation::kInternal);
    installer->set_expected_id(kExtensionId);
    installer->set_is_update(!first);
    // Grants what this version asks for. If an update ever asks for more, the
    // browser switches it off and asks the person first.
    installer->set_allow_silent_install(first);
    // The browser just started, so nothing is lost by updating now.
    installer->set_install_immediately(true);
    installer->AddInstallerCallback(
        base::BindOnce(&Keeper::Installed, weak_factory_.GetWeakPtr(), first));
    installer->InstallCrxFile(file);
  }

  void Installed(bool first,
                 const std::optional<extensions::CrxInstallError>& error) {
    if (error) {
      LOG(ERROR) << "Could not install uBlock Origin: " << error->message();
      return;
    }
    if (!first) {
      return;
    }
    if (starts_off_ ||
        std::ranges::any_of(
            extensions::ExtensionRegistry::Get(profile_)->enabled_extensions(),
            [](const auto& extension) {
              return kOtherBlockers.contains(extension->id());
            })) {
      TurnOff();
    }
  }

  const raw_ptr<Profile> profile_;
  std::vector<std::string> default_lists_;
  bool starts_off_ = false;
  base::WeakPtrFactory<Keeper> weak_factory_{this};
};

}  // namespace

void Start(Profile* profile) {
  if (!profile->IsRegularProfile() || !IsWanted() ||
      profile->GetUserData(kUserDataKey)) {
    return;
  }
  auto keeper = std::make_unique<Keeper>(profile);
  auto* started = keeper.get();
  profile->SetUserData(kUserDataKey, std::move(keeper));
  started->Start();
}

void ImportSettings(Profile* profile,
                    base::DictValue settings,
                    base::OnceCallback<void(bool)> done) {
  auto* keeper = static_cast<Keeper*>(profile->GetUserData(kUserDataKey));
  if (!keeper) {
    std::move(done).Run(false);
    return;
  }
  keeper->ImportSettings(std::move(settings), std::move(done));
}

void TurnOff(Profile* profile) {
  if (auto* keeper = static_cast<Keeper*>(profile->GetUserData(kUserDataKey))) {
    keeper->TurnOff();
  }
}

}  // namespace bundled_ublock
