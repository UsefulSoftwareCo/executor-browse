// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license in the LICENSE file.

#include "chrome/browser/ui/views/squishy_shell/shell_storage_bridge.h"

#include <algorithm>
#include <cstdint>

#include "base/files/file_util.h"
#include "base/files/important_file_writer.h"
#include "base/functional/bind.h"
#include "base/json/json_reader.h"
#include "base/json/json_writer.h"
#include "base/no_destructor.h"
#include "base/task/sequenced_task_runner.h"
#include "base/task/thread_pool.h"
#include "base/uuid.h"
#include "chrome/browser/executor/context_partition.h"
#include "chrome/browser/executor/squishy_sync/context_metadata.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface_iterator.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/views/squishy_shell/shell_assets.h"
#include "chrome/browser/ui/views/squishy_shell/shell_bridge.h"
#include "chrome/browser/ui/views/squishy_shell/squishy_shell_host.h"
#include "chrome/common/chrome_constants.h"

namespace squishy_shell {
namespace {
// A single writer across windows, including read/modify/write of the spaces
// file.
base::SequencedTaskRunner& Files() {
  static base::NoDestructor<scoped_refptr<base::SequencedTaskRunner>> runner(
      base::ThreadPool::CreateSequencedTaskRunner(
          {base::MayBlock(), base::TaskShutdownBehavior::BLOCK_SHUTDOWN}));
  return **runner;
}
// Writes finish in order, but renderer acknowledgements across windows may
// arrive in a different order. Apply only the latest committed selection.
uint64_t selection_generation = 0;
constexpr size_t kLimit = 4 * 1024 * 1024;
bool Write(const base::FilePath& path, const base::DictValue& value) {
  auto json = base::WriteJson(value);
  return json && json->size() <= kLimit &&
         base::ImportantFileWriter::WriteFileAtomically(path, *json);
}
RpcResult Read(const base::FilePath& path) {
  if (!base::PathExists(path)) {
    return Ok();
  }
  std::string json;
  if (base::ReadFileToStringWithMaxSize(path, &json, kLimit)) {
    if (auto value = base::JSONReader::ReadDict(json, base::JSON_PARSE_RFC)) {
      return Ok(std::move(*value));
    }
  }
  return Error("Cannot read " + path.BaseName().AsUTF8Unsafe());
}
base::FilePath Directory(Profile* profile) {
  // Only the primary profile uses the shared launcher directory.
  return profile->GetBaseName().AsUTF8Unsafe() == chrome::kInitialProfile
             ? ShellAssets::Get().user_data
             : profile->GetPath();
}
void Broadcast(Profile* profile,
               std::string_view name,
               const base::DictValue& fields) {
  for (auto* host : SquishyShellHost::All()) {
    if (host->profile() == profile) {
      host->Emit(name, fields.Clone());
    }
  }
}
RpcResult Prefs(base::FilePath root,
                base::FilePath profile,
                base::FilePath config,
                base::DictValue params) {
  auto path = root.AppendASCII("squishy-shell-prefs.json");
  if (auto* prefs = params.FindDict("prefs")) {
    double now = JsTime(base::Time::Now());
    if (!Write(path, *prefs)) {
      return Error("Cannot save preferences");
    }
    return Ok(base::DictValue().Set("ok", true).Set("updatedAt", now));
  }
  if (base::PathExists(path)) {
    return Read(path);
  }
  for (const auto& dir : {root, profile, config}) {
    if (dir.empty()) {
      continue;
    }
    for (auto name : {"preferences.json"}) {
      auto old = dir.AppendASCII(name);
      if (!base::PathExists(old)) {
        continue;
      }
      ASSIGN_OR_RETURN(auto value, Read(old));
      if (!value.is_dict() || !Write(path, value.GetDict())) {
        return Error("Cannot import preferences");
      }
      return Ok(std::move(value));
    }
  }
  return Ok();
}
enum class Action {
  kList,
  kPut,
  kSeed,
  kDelete,
  kRemote,
  kAcknowledge,
  kReplay
};
bool IsLocalPut(Action action) {
  return action == Action::kPut || action == Action::kSeed;
}
RpcResult Spaces(base::FilePath root, Action action, base::DictValue space) {
  auto path = root.AppendASCII("squishy-spaces.json");
  ASSIGN_OR_RETURN(auto data, Read(path));
  if (data.is_none()) {
    data = base::Value(base::DictValue().Set("spaces", base::ListValue()));
  }
  auto& dict = data.GetDict();
  auto* list = dict.FindList("spaces");
  if (!list) {
    return Error("Invalid spaces file");
  }
  // The Space and its mutation id commit in one atomic write. All inbound
  // messages check that same file on the writer sequence, even during boot.
  auto* pending = dict.EnsureDict("pendingSync");
  if (action == Action::kReplay) {
    base::ListValue edits;
    for (const auto& entry : *list) {
      const auto* id =
          entry.is_dict() ? entry.GetDict().FindString("id") : nullptr;
      const auto* mutation = id ? pending->FindString(*id) : nullptr;
      if (mutation) {
        edits.Append(entry.GetDict().Clone().Set("mutationId", *mutation));
      }
    }
    return Ok(std::move(edits));
  }
  if (action != Action::kList) {
    const std::string id = *space.FindString("id");
    if (action == Action::kAcknowledge) {
      const auto* mutation = pending->FindString(id);
      if (!mutation || *mutation != *space.FindString("mutationId")) {
        return Ok();
      }
      pending->Remove(id);
      return Write(path, dict) ? Ok() : Error("Cannot acknowledge space edit");
    }
    auto* deleted = dict.EnsureDict("deleted");
    if (action == Action::kRemote &&
        (deleted->contains(id) || pending->contains(id))) {
      return Ok();
    }
    auto item = std::ranges::find_if(*list, [&](const base::Value& value) {
      auto* key = value.is_dict() ? value.GetDict().FindString("id") : nullptr;
      return key && *key == id;
    });
    // Initial imports can race a delete or edit from another window. Check
    // both the live list and tombstones on the same sequence as the write.
    if (action == Action::kSeed && (item != list->end() || deleted->contains(id))) {
      return Ok();
    }
    if (action == Action::kDelete) {
      if (item != list->end()) {
        list->erase(item);
      }
      // Deletion is local only and supersedes any pending metadata put.
      pending->Remove(id);
      deleted->Set(id, true);
    } else {
      if (IsLocalPut(action)) {
        pending->Set(id, *space.FindString("mutationId"));
        space.Remove("mutationId");
      }
      deleted->Remove(id);
      if (item == list->end()) {
        list->Append(std::move(space));
      } else {
        if (action == Action::kRemote && item->GetDict() == space) {
          return Ok();
        }
        *item = base::Value(std::move(space));
      }
    }
    if (!Write(path, dict)) {
      return Error("Cannot save spaces");
    }
  }
  return Ok(base::DictValue().Set("spaces", std::move(*list)));
}
void UpdateSpaces(Profile* profile,
                  Action action,
                  base::DictValue space,
                  RpcCallback callback) {
  if (IsLocalPut(action)) {
    space.Set("mutationId", base::Uuid::GenerateRandomV4().AsLowercaseString());
  }
  auto written = space.Clone();
  Files().PostTaskAndReplyWithResult(
      FROM_HERE,
      base::BindOnce(&Spaces, Directory(profile), action, std::move(written)),
      base::BindOnce(
          [](base::WeakPtr<Profile> profile, Action action,
             base::DictValue space, RpcCallback callback, RpcResult result) {
            if (action == Action::kSeed && result.has_value() &&
                result->is_none()) {
              // No change means no outgoing mutation or SpacesChanged event.
              result = Ok(base::DictValue().Set("ok", true));
            } else if (profile && result.has_value() &&
                       action == Action::kReplay) {
              for (const auto& edit : result->GetList()) {
                squishy_sync::PublishMetadata(
                    profile.get(), edit.GetDict(),
                    *edit.GetDict().FindString("mutationId"));
              }
            } else if (profile && result.has_value() && result->is_dict() &&
                       action != Action::kList) {
              if (IsLocalPut(action)) {
                squishy_sync::PublishMetadata(
                    profile.get(), space, *space.FindString("mutationId"));
              }
              Broadcast(profile.get(), "SpacesChanged", result->GetDict());
              result = Ok(base::DictValue().Set("ok", true));
            }
            if (callback) {
              std::move(callback).Run(std::move(result));
            } else if (!result.has_value()) {
              LOG(ERROR) << result.error();
            }
          },
          profile->GetWeakPtr(), action, std::move(space),
          std::move(callback)));
}
bool InUse(Profile* profile, const std::string& id) {
  for (auto* window : GetAllBrowserWindowInterfaces()) {
    if (window->GetProfile() != profile) {
      continue;
    }
    auto* tabs = window->GetTabStripModel();
    for (int i = 0; tabs && i < tabs->count(); ++i) {
      if (executor::GetContextIdForWebContents(tabs->GetWebContentsAt(i))
              .value_or(kDefaultContextId) == id) {
        return true;
      }
    }
  }
  return false;
}
void Invoke(SquishyShellHost* host,
            std::string method,
            const base::DictValue& params,
            RpcCallback callback) {
  Profile* profile = host->profile();
  if (method == "shell.getUiSource") {
    std::move(callback).Run(Ok(host->UiSource()));
    return;
  }
  if (!profile->IsRegularProfile()) {
    std::move(callback).Run(Error("Requires a regular profile"));
    return;
  }
  if (method.starts_with("shellStorage.")) {
    const auto* prefs =
        method == "shellStorage.savePrefs" ? params.FindDict("prefs") : nullptr;
    if (!prefs && method == "shellStorage.savePrefs") {
      std::move(callback).Run(Error("prefs must be an object"));
      return;
    }
    auto config =
        profile->GetBaseName().AsUTF8Unsafe() == chrome::kInitialProfile
            ? ShellAssets::Get().config_dir
            : base::FilePath();
    Files().PostTaskAndReplyWithResult(
        FROM_HERE,
        base::BindOnce(&Prefs, Directory(profile), profile->GetPath(), config,
                       prefs ? params.Clone() : base::DictValue()),
        base::BindOnce(
            [](base::WeakPtr<Profile> profile, base::Value prefs,
               RpcCallback callback, RpcResult result) {
              if (profile && prefs.is_dict() && result.has_value()) {
                Broadcast(profile.get(), "ShellPrefsChanged",
                          base::DictValue()
                              .Set("prefs", std::move(prefs))
                              .Set("updatedAt",
                                   *result->GetDict().FindDouble("updatedAt")));
              }
              std::move(callback).Run(std::move(result));
            },
            profile->GetWeakPtr(),
            prefs ? base::Value(prefs->Clone()) : base::Value(),
            std::move(callback)));
    return;
  }
  if (method == "spaces.list") {
    UpdateSpaces(profile, Action::kList, {}, std::move(callback));
    return;
  }
  auto* id = params.FindString("id");
  if (!id || id->empty() || id->size() > 128) {
    std::move(callback).Run(Error("Invalid space id"));
    return;
  }
  auto space = base::DictValue().Set("id", *id);
  if (method == "spaces.delete") {
    if (InUse(profile, *id)) {
      std::move(callback).Run(Error("Space still has open tabs"));
      return;
    }
    UpdateSpaces(profile, Action::kDelete, std::move(space),
                 std::move(callback));
    return;
  }
  const auto* label = params.FindString("label");
  const auto* color = params.FindString("color");
  if (!label || !color || label->empty() || label->size() > 512 ||
      color->size() > 128) {
    std::move(callback).Run(Error("Invalid space label or color"));
    return;
  }
  space.Set("label", *label);
  space.Set("color", *color);
  const bool seed = params.FindBool("seed").value_or(false);
  UpdateSpaces(profile, seed ? Action::kSeed : Action::kPut, std::move(space),
               std::move(callback));
}
}  // namespace
void ShellStorageBridge::Register(SquishyShellHost* host,
                                  MethodTable& methods) {
  for (auto method :
       {"shell.getUiSource", "shellStorage.loadPrefs", "shellStorage.savePrefs",
        "spaces.list", "spaces.put", "spaces.delete"}) {
    methods.Add(method, base::BindRepeating(&Invoke, base::Unretained(host),
                                            std::string(method)));
  }
}
base::CallbackListSubscription ShellStorageBridge::ObserveSync() {
  using Event = squishy_sync::MetadataEvent;
  return squishy_sync::ObserveMetadata(base::BindRepeating(
      [](Profile* profile, Event event, const base::DictValue& space) {
        switch (event) {
          case Event::kRemote:
            UpdateSpaces(profile, Action::kRemote, space.Clone(), {});
            break;
          case Event::kAcknowledged:
            UpdateSpaces(profile, Action::kAcknowledge, space.Clone(), {});
            break;
          case Event::kCaughtUp:
            UpdateSpaces(profile, Action::kReplay, {}, {});
            break;
        }
      }));
}
void ShellStorageBridge::SelectUi(base::FilePath dir,
                                  RpcCallback callback,
                                  base::WeakPtr<ShellBridge> bridge) {
  auto& assets = ShellAssets::Get();
  if (assets.bundled.empty()) {
    std::move(callback).Run(Error("No bundled shell available"));
    return;
  }
  Files().PostTaskAndReplyWithResult(
      FROM_HERE,
      base::BindOnce(
          [](base::FilePath root, base::FilePath dir) -> RpcResult {
            if (!dir.empty() && (!dir.IsAbsolute() || dir.ReferencesParent() ||
                                 !HasIndex(dir))) {
              return Error(
                  "Override needs index.html in an absolute directory");
            }
            auto settings =
                base::DictValue()
                    .Set("overrideDir", dir.empty()
                                            ? base::Value()
                                            : base::Value(dir.AsUTF8Unsafe()))
                    .Set("resetDev", true);
            if (!Write(root.AppendASCII("shell-ui-config.json"), settings)) {
              return Error("Cannot save UI selection");
            }
            return Ok(base::DictValue().Set("ok", true));
          },
          assets.user_data, dir),
      base::BindOnce(
          [](base::FilePath dir, base::WeakPtr<ShellBridge> bridge,
             RpcCallback callback, RpcResult result) {
            bool ok = result.has_value();
            std::move(callback).Run(std::move(result));
            if (!ok) {
              return;
            }
            auto reload = base::BindOnce(
                [](uint64_t generation, base::FilePath dir) {
                  if (generation == selection_generation) {
                    SquishyShellHost::SwitchUi(std::move(dir));
                  }
                },
                ++selection_generation, std::move(dir));
            if (bridge) {
              bridge->AfterReply(std::move(reload));
            } else {
              base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
                  FROM_HERE, std::move(reload));
            }
          },
          dir, bridge, std::move(callback)));
}
void ShellStorageBridge::SaveHosting(bool enabled, RpcCallback callback) {
  Files().PostTaskAndReplyWithResult(
      FROM_HERE,
      base::BindOnce(
          [](base::FilePath root, bool enabled) -> RpcResult {
            if (!Write(root.AppendASCII("squishy-host-config.json"),
                       base::DictValue().Set("hostEnabled", enabled))) {
              return Error("Cannot save hosting setting");
            }
            return Ok(base::DictValue().Set("ok", true));
          },
          ShellAssets::Get().user_data, enabled),
      std::move(callback));
}
}  // namespace squishy_shell
