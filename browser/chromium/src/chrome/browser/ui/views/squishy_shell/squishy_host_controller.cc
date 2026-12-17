// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license in the LICENSE file.

#include "chrome/browser/ui/views/squishy_shell/squishy_host_controller.h"

#include "build/build_config.h"
#if BUILDFLAG(IS_POSIX)
#include <signal.h>
#endif

#include <algorithm>
#include <utility>

#include "base/command_line.h"
#include "base/environment.h"
#include "base/files/file_util.h"
#include "base/functional/bind.h"
#include "base/json/json_reader.h"
#include "base/json/json_writer.h"
#include "base/logging.h"
#include "base/no_destructor.h"
#include "base/path_service.h"
#include "base/process/launch.h"
#include "base/process/process.h"
#include "base/task/thread_pool.h"
#include "base/threading/sequence_bound.h"
#include "chrome/browser/browser_process.h"
#include "chrome/browser/executor/malleable_config/malleable_config.h"
#include "chrome/browser/executor/squishy_sync/context_metadata.h"
#include "chrome/browser/executor/squishy_sync/squishy_sync_switches.h"
#include "chrome/browser/lifetime/browser_shutdown.h"
#include "chrome/browser/lifetime/termination_notification.h"
#include "chrome/browser/profiles/keep_alive/profile_keep_alive_types.h"
#include "chrome/browser/profiles/keep_alive/scoped_profile_keep_alive.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/browser_window/public/global_browser_collection.h"
#include "chrome/browser/ui/views/squishy_shell/shell_assets.h"
#include "chrome/browser/ui/views/squishy_shell/shell_storage_bridge.h"
#include "chrome/browser/ui/views/squishy_shell/squishy_shell_host.h"
#include "chrome/common/chrome_paths.h"
#include "components/keep_alive_registry/keep_alive_types.h"
#include "components/keep_alive_registry/scoped_keep_alive.h"
#include "net/base/load_flags.h"
#include "net/base/net_errors.h"
#include "net/http/http_request_headers.h"
#include "net/http/http_response_headers.h"
#include "net/traffic_annotation/network_traffic_annotation.h"
#include "services/network/public/cpp/resource_request.h"
#include "services/network/public/cpp/shared_url_loader_factory.h"
#include "services/network/public/cpp/simple_url_loader.h"
#include "services/network/public/mojom/url_response_head.mojom.h"
#include "ui/base/base_window.h"

#if BUILDFLAG(IS_WIN)
#include <windows.h>

#include "base/win/scoped_handle.h"
#endif

namespace squishy_shell {
namespace {

SquishyHostController* controller = nullptr;

constexpr base::TimeDelta kRequestTimeout = base::Seconds(8);
constexpr base::TimeDelta kFirstHealthProbe = base::Milliseconds(100);
constexpr base::TimeDelta kMaxHealthProbe = base::Seconds(2);
constexpr base::TimeDelta kStatusInterval = base::Seconds(5);
constexpr base::TimeDelta kExitPollInterval = base::Seconds(1);
constexpr base::TimeDelta kTerminateGrace = base::Seconds(3);
// A sidecar that ran this long before exiting was healthy: its exit starts a
// new backoff series instead of continuing a crash loop.
constexpr base::TimeDelta kHealthyUptime = base::Seconds(60);
constexpr size_t kMaxReply = 4 * 1024 * 1024;

constexpr auto kControlTraffic =
    net::DefineNetworkTrafficAnnotation("squishy_sidecar_control", R"(
  semantics {
    sender: "Squishy Browser"
    description:
      "Controls the browser's own local `sq` sidecar daemon: its health, the "
      "hosting role, vaults, conflicts and agent authorizations."
    trigger: "Browser start, and user actions in browser settings."
    data: "The local control credential, vault and client names, "
          "pairing codes."
    destination: LOCAL
  }
  policy {
    cookies_allowed: NO
    setting: "Only when the browser ships its sidecar."
    policy_exception_justification: "Local browser settings."
  }
)");

bool FileExists(const base::FilePath& path) {
  return base::PathExists(path) && !base::DirectoryExists(path);
}

void PersistHosting(bool enabled) {
  ShellStorageBridge::SaveHosting(enabled, base::BindOnce([](RpcResult result) {
                                    if (!result.has_value()) {
                                      LOG(ERROR) << result.error();
                                    }
                                  }));
}

void Emit(Profile* profile,
          std::string_view tag,
          const base::DictValue& fields) {
  if (!profile) {
    return;
  }
  for (auto* host : SquishyShellHost::All()) {
    if (host->profile() == profile) {
      host->Emit(tag, fields.Clone());
    }
  }
}

void LogFailure(RpcResult result) {
  if (!result.has_value()) {
    LOG(ERROR) << result.error();
  }
}

}  // namespace

// The sidecar process, owned on its own blocking sequence: launching,
// reaping and terminating never overlap (one waitpid owner).
class SidecarProcess {
 public:
  SidecarProcess() = default;
  SidecarProcess(const SidecarProcess&) = delete;
  SidecarProcess& operator=(const SidecarProcess&) = delete;
  ~SidecarProcess() { Terminate(); }

  bool Launch(const base::CommandLine& command,
              const base::FilePath& token_file,
              const std::string& token) {
    Terminate();
    // Restore the browser's token even if the file was lost during a crash.
    if (!sidecar::WritePrivateFile(token_file, token)) {
      LOG(ERROR) << "Squishy: cannot write " << token_file;
      return false;
    }
    base::LaunchOptions options;
    // No kill_on_parent_death: Linux delivers it when the launching thread
    // exits, and this pool thread can be reclaimed while the browser runs.
#if BUILDFLAG(IS_WIN)
    // A crashed browser takes its sidecar with it: closing the last handle
    // of the job kills it.
    options.start_hidden = true;
    if (!job_.is_valid()) {
      job_.Set(::CreateJobObject(nullptr, nullptr));
      if (job_.is_valid() &&
          !base::SetJobObjectLimitFlags(job_.get(),
                                        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE)) {
        job_.Close();
      }
    }
    options.job_handle = job_.get();
#endif
    process_ = base::LaunchProcess(command, options);
    if (!process_.IsValid()) {
      LOG(ERROR) << "Squishy: cannot start the sidecar "
                 << command.GetProgram();
      return false;
    }
    return true;
  }

  // The exit code once the process has exited.
  std::optional<int> Poll() {
    int code = 0;
    if (!process_.IsValid()) {
      return -1;
    }
    if (!process_.WaitForExitWithTimeout(base::TimeDelta(), &code)) {
      return std::nullopt;
    }
    process_ = base::Process();
    return code;
  }

  // SIGTERM, then SIGKILL after a grace period (TerminateProcess on
  // Windows, where sq has no signal handler to run).
  void Terminate() {
    if (!process_.IsValid()) {
      return;
    }
#if BUILDFLAG(IS_POSIX)
    if (kill(process_.Pid(), SIGTERM) == 0 &&
        process_.WaitForExitWithTimeout(kTerminateGrace, nullptr)) {
      process_ = base::Process();
      return;
    }
    kill(process_.Pid(), SIGKILL);
    process_.WaitForExitWithTimeout(kTerminateGrace, nullptr);
#else
    process_.Terminate(0, /*wait=*/true);
#endif
    process_ = base::Process();
  }

 private:
  base::Process process_;
#if BUILDFLAG(IS_WIN)
  base::win::ScopedHandle job_;
#endif
};

SquishyHostController* SquishyHostController::Get() {
  return controller;
}

// Runs in PreEarlyInitialization, before the browser's threads, so blocking
// file IO is allowed and the sync client's switches are set before any
// profile reads them.
SquishyHostController::SquishyHostController() {
  controller = this;
  base::CommandLine& command = *base::CommandLine::ForCurrentProcess();
  auto env = base::Environment::Create();
  if (command.HasSwitch(sidecar::kNoSidecarSwitch)) {
    return;
  }
  std::optional<base::FilePath> binary = sidecar::FindBinary(
      command, *env, base::PathService::CheckedGet(base::DIR_EXE), &FileExists);
  if (!binary) {
    // Development builds without a bundled sq.
    return;
  }
  std::optional<int> port = sidecar::Port(command, *env);
  base::FilePath data_dir = sidecar::DataDir(
      command, *env, base::PathService::CheckedGet(chrome::DIR_USER_DATA));
  if (!port || data_dir.empty()) {
    LOG(ERROR) << "Squishy: invalid sidecar port or data directory; the "
                  "sidecar is off";
    return;
  }
  auto token = sidecar::LoadOrCreateControlToken(data_dir);
  const base::FilePath token_file =
      data_dir.AppendASCII(sidecar::kControlTokenFile);
  if (!token) {
    LOG(ERROR) << "Squishy: cannot prepare " << token_file
               << "; the sidecar is off";
    return;
  }
  binary_ = *binary;
  data_dir_ = std::move(data_dir);
  token_file_ = token_file;
  token_ = std::move(*token);
  port_ = *port;
  if (command.HasSwitch(squishy_sync::switches::kSquishySyncUrl)) {
    // A development build pointed at another daemon: never send it the
    // sidecar token.
    LOG(WARNING) << "Squishy: --malleable-sync-url set; the sync client does "
                    "not use the sidecar";
    return;
  }
  command.AppendSwitchASCII(squishy_sync::switches::kSquishySyncUrl,
                            sidecar::SyncUrl(port_).spec());
  // The recovery key seals the sync client's offline edits across sessions;
  // without one they are only kept while the sidecar token is the same.
  std::optional<std::string> recovery =
      sidecar::LoadOrCreateRecoveryKey(data_dir_);
  malleable_config::SetLocalSyncCredentials(
      token_, recovery.value_or(token_),
      [] { return std::optional<std::string>(std::string()); });
}

SquishyHostController::~SquishyHostController() {
  Shutdown();
  controller = nullptr;
}

void SquishyHostController::Shutdown() {
  if (shutting_down_) {
    return;
  }
  shutting_down_ = true;
  terminating_ = {};
  if (profile_) {
    OnProfileWillBeDestroyed(profile_);
  }
  restart_timer_.Stop();
  health_timer_.Stop();
  status_timer_.Stop();
  exit_timer_.Stop();
  weak_factory_.InvalidateWeakPtrs();
  ready_ = false;
  // Destroyed on its BLOCK_SHUTDOWN sequence: thread pool shutdown waits for
  // the sidecar to exit (at most twice kTerminateGrace).
  process_.Reset();
}

bool SquishyHostController::ShouldReattach(Profile* profile) const {
  return profile && !profile_ && profile->IsRegularProfile() &&
         !primary_profile_path_.empty() &&
         profile->GetPath() == primary_profile_path_ &&
         !browser_shutdown::HasShutdownStarted() &&
         !browser_shutdown::IsTryingToQuit();
}

void SquishyHostController::OnProfileWillBeDestroyed(Profile* profile) {
  // The sidecar keeps running: a reopened profile reattaches to it.
  profile->RemoveObserver(this);
  profile_ = nullptr;
  profile_keep_alive_.reset();
  keep_alive_.reset();
}

void SquishyHostController::Init(Profile* profile) {
  if (!profile->IsRegularProfile() || profile_ || shutting_down_) {
    return;
  }
  const bool first = primary_profile_path_.empty();
  if (first) {
    primary_profile_path_ = profile->GetPath();
    // The saved role. A reattached profile (macOS Dock) keeps the role the
    // session has now.
    enabled_ = ShellAssets::Get().hosting.value_or(false);
  }
  profile_ = profile;
  profile_->AddObserver(this);
  if (!terminating_) {
    terminating_ = browser_shutdown::AddAppTerminatingCallback(base::BindOnce(
        &SquishyHostController::Shutdown, base::Unretained(this)));
  }
  StartSidecar();
  UpdateKeepAlive();
  Notify();
}

void SquishyHostController::StartSidecar() {
  if (binary_.empty() || shutting_down_ || !process_.is_null()) {
    return;
  }
  process_ = base::SequenceBound<SidecarProcess>(
      base::ThreadPool::CreateSequencedTaskRunner(
          {base::MayBlock(), base::WithBaseSyncPrimitives(),
           base::TaskPriority::USER_BLOCKING,
           base::TaskShutdownBehavior::BLOCK_SHUTDOWN}));
  status_timer_.Start(FROM_HERE, kStatusInterval,
                      base::BindRepeating(&SquishyHostController::PollStatus,
                                          weak_factory_.GetWeakPtr()));
  Launch();
}

// Supervision ----------------------------------------------------------------

void SquishyHostController::Launch() {
  if (shutting_down_ || launching_ || process_.is_null() ||
      browser_shutdown::HasShutdownStarted()) {
    return;
  }
  launching_ = true;
  ready_ = false;
  status_ = {};
  const uint64_t generation = ++generation_;
  started_ = base::Time::Now();
  process_.AsyncCall(&SidecarProcess::Launch)
      .WithArgs(sidecar::ServeCommand(binary_, data_dir_, port_, token_file_),
                token_file_, token_)
      .Then(base::BindOnce(&SquishyHostController::OnLaunched,
                           weak_factory_.GetWeakPtr(), generation));
}

void SquishyHostController::OnLaunched(uint64_t generation, bool launched) {
  if (generation != generation_) {
    return;
  }
  launching_ = false;
  if (!launched) {
    OnExited(generation, -1);
    return;
  }
  LOG(WARNING) << "Squishy: sidecar started on 127.0.0.1:" << port_;
  health_delay_ = kFirstHealthProbe;
  health_timer_.Start(FROM_HERE, health_delay_,
                      base::BindOnce(&SquishyHostController::ProbeHealth,
                                     weak_factory_.GetWeakPtr()));
  exit_timer_.Start(FROM_HERE, kExitPollInterval,
                    base::BindRepeating(&SquishyHostController::PollExit,
                                        weak_factory_.GetWeakPtr()));
}

void SquishyHostController::PollExit() {
  if (process_.is_null()) {
    return;
  }
  process_.AsyncCall(&SidecarProcess::Poll)
      .Then(base::BindOnce(
          [](base::WeakPtr<SquishyHostController> self, uint64_t generation,
             std::optional<int> code) {
            if (self && code) {
              self->OnExited(generation, *code);
            }
          },
          weak_factory_.GetWeakPtr(), generation_));
}

void SquishyHostController::OnExited(uint64_t generation, int exit_code) {
  if (generation != generation_ || shutting_down_) {
    return;
  }
  launching_ = false;
  ready_ = false;
  health_timer_.Stop();
  exit_timer_.Stop();
  if (base::Time::Now() - started_ > kHealthyUptime) {
    crashes_ = 0;
  }
  LOG(ERROR) << "Squishy: sidecar exited with " << exit_code;
  ScheduleRestart();
}

void SquishyHostController::ScheduleRestart() {
  if (shutting_down_ || browser_shutdown::HasShutdownStarted() ||
      browser_shutdown::IsTryingToQuit()) {
    return;
  }
  constexpr int kDelays[] = {1, 2, 5, 10, 20, 30};
  const int seconds = kDelays[std::min(crashes_, 5)];
  ++crashes_;
  LOG(ERROR) << "Squishy: sidecar failure " << crashes_ << ", restarting in "
             << seconds << "s";
  restart_timer_.Start(FROM_HERE, base::Seconds(seconds),
                       base::BindOnce(&SquishyHostController::Launch,
                                      weak_factory_.GetWeakPtr()));
  Notify();
}

void SquishyHostController::ProbeHealth() {
  const uint64_t generation = generation_;
  Request(
      sidecar::HttpCall{"GET", "health", std::nullopt},
      base::BindOnce(
          [](base::WeakPtr<SquishyHostController> self, uint64_t generation,
             int status, std::optional<std::string> body) {
            if (!self || generation != self->generation_ || self->launching_) {
              return;
            }
            std::optional<base::DictValue> health =
                status == 200 && body
                    ? base::JSONReader::ReadDict(*body, base::JSON_PARSE_RFC)
                    : std::nullopt;
            if (health && health->FindBool("ok").value_or(false)) {
              if (health->FindInt("protocolVersion").value_or(0) != 1) {
                LOG(ERROR) << "Squishy: the sidecar speaks another "
                              "protocol version";
              }
              self->ready_ = true;
              self->PollStatus();
              return;
            }
            self->health_delay_ =
                std::min(self->health_delay_ * 2, kMaxHealthProbe);
            self->health_timer_.Start(
                FROM_HERE, self->health_delay_,
                base::BindOnce(&SquishyHostController::ProbeHealth, self));
          },
          weak_factory_.GetWeakPtr(), generation));
}

void SquishyHostController::PollStatus() {
  if (!ready_) {
    return;
  }
  Request(sidecar::HttpCall{"GET", "hosting/status", std::nullopt},
          base::BindOnce(&SquishyHostController::OnStatus,
                         weak_factory_.GetWeakPtr()));
}

void SquishyHostController::OnStatus(int status,
                                     std::optional<std::string> body) {
  std::optional<base::DictValue> raw =
      status == 200 && body
          ? base::JSONReader::ReadDict(*body, base::JSON_PARSE_RFC)
          : std::nullopt;
  if (!raw) {
    return;
  }
  auto next = sidecar::PublicReply("hosting.getStatus", *raw);
  if (!next.has_value()) {
    return;
  }
  if (std::optional<bool> enabled = next->FindBool("enabled");
      enabled && *enabled != enabled_) {
    // The daemon owns the hosting role (sq hosting, another client):
    // mirror it into the browser's saved preference.
    enabled_ = *enabled;
    stopped_ = false;
    PersistHosting(enabled_);
  }
  // Ask the last active shell of this profile to confirm an agent's access
  // request. The public OAuth page has no authority to grant it.
  if (const std::string* review = raw->FindString("reviewRequestId");
      review && *review != last_review_request_ && profile_) {
    last_review_request_ = *review;
    GlobalBrowserCollection::GetInstance()->ForEach(
        [&](BrowserWindowInterface* window) {
          auto* host = SquishyShellHost::FromBrowser(window);
          if (!host || host->profile() != profile_ ||
              !host->IsShellUiActive() || host->IsTabFullscreen() ||
              !window->GetWindow()) {
            return true;
          }
          host->Emit("AgentAccessChanged",
                     base::DictValue().Set("reviewRequestId", *review));
          window->GetWindow()->Activate();
          return false;
        },
        BrowserCollection::Order::kActivation);
  }
  const bool changed = *next != status_;
  status_ = std::move(*next);
  UpdateKeepAlive();
  if (changed) {
    Notify();
  }
}

// The sidecar's API ----------------------------------------------------------

void SquishyHostController::Request(sidecar::HttpCall call, Reply reply) {
  scoped_refptr<network::SharedURLLoaderFactory> factory =
      g_browser_process ? g_browser_process->shared_url_loader_factory()
                        : nullptr;
  if (binary_.empty() || !factory) {
    std::move(reply).Run(0, std::nullopt);
    return;
  }
  auto request = std::make_unique<network::ResourceRequest>();
  request->url = sidecar::BaseUrl(port_).Resolve("v1/" + call.path);
  request->method = call.method;
  request->credentials_mode = network::mojom::CredentialsMode::kOmit;
  request->redirect_mode = network::mojom::RedirectMode::kError;
  request->load_flags = net::LOAD_DISABLE_CACHE | net::LOAD_BYPASS_PROXY;
  request->headers.SetHeader(net::HttpRequestHeaders::kAuthorization,
                             "Bearer " + token_);
  auto loader =
      network::SimpleURLLoader::Create(std::move(request), kControlTraffic);
  loader->SetAllowHttpErrorResults(true);
  loader->SetTimeoutDuration(kRequestTimeout);
  if (call.body) {
    loader->AttachStringForUpload(base::WriteJson(*call.body).value_or("{}"),
                                  "application/json");
  }
  auto* raw = loader.get();
  raw->DownloadToString(factory.get(),
                        base::BindOnce(
                            [](std::unique_ptr<network::SimpleURLLoader> loader,
                               Reply reply, std::optional<std::string> body) {
                              const auto* head = loader->ResponseInfo();
                              const int status =
                                  loader->NetError() == net::OK && head &&
                                          head->headers
                                      ? head->headers->response_code()
                                      : 0;
                              std::move(reply).Run(status, std::move(body));
                            },
                            std::move(loader), std::move(reply)),
                        kMaxReply);
}

void SquishyHostController::Proxy(
    std::string method,
    sidecar::HttpCall call,
    base::OnceCallback<void(RpcResult)> callback) {
  if (binary_.empty()) {
    std::move(callback).Run(
        Error("The Squishy sidecar is not bundled with this browser"));
    return;
  }
  if (!ready_) {
    std::move(callback).Run(Error("The Squishy sidecar is starting"));
    return;
  }
  Request(
      std::move(call),
      base::BindOnce(
          [](std::string method, base::OnceCallback<void(RpcResult)> callback,
             int status, std::optional<std::string> body) {
            if (status >= 400 && status < 500 && body) {
              std::string message = sidecar::PublicError(*body);
              if (!message.empty()) {
                std::move(callback).Run(Error(std::move(message)));
                return;
              }
            }
            std::optional<base::DictValue> reply;
            if (status >= 200 && status < 300 && body) {
              reply = body->empty() ? base::DictValue()
                                    : base::JSONReader::ReadDict(
                                          *body, base::JSON_PARSE_RFC);
            }
            if (!reply) {
              std::move(callback).Run(Error("Local control request failed"));
              return;
            }
            std::move(callback).Run(
                RpcResult(sidecar::PublicReply(method, *reply)));
          },
          std::move(method), std::move(callback)));
}

void SquishyHostController::RegisterMethods(SquishyShellHost* host,
                                            MethodTable& methods) {
  for (const char* method : sidecar::kProxiedMethods) {
    methods.Add(method, base::BindRepeating(&SquishyHostController::Invoke,
                                            Get()->weak_factory_.GetWeakPtr(),
                                            base::Unretained(host),
                                            std::string(method)));
  }
}

void SquishyHostController::Invoke(SquishyShellHost* host,
                                   std::string method,
                                   const base::DictValue& params,
                                   RpcCallback callback) {
  if (host->profile() != profile_) {
    std::move(callback).Run(Error("Only available in the primary profile"));
    return;
  }
  if (method == "hosting.getStatus" && !ready_) {
    std::move(callback).Run(Ok(Status()));
    return;
  }
  base::expected<sidecar::HttpCall, std::string> call =
      sidecar::Translate(method, params);
  if (!call.has_value()) {
    std::move(callback).Run(Error(std::move(call.error())));
    return;
  }
  Proxy(method, std::move(*call),
        base::BindOnce(&SquishyHostController::OnProxied,
                       weak_factory_.GetWeakPtr(), method, params.Clone(),
                       std::move(callback)));
}

void SquishyHostController::OnProxied(std::string method,
                                      base::DictValue params,
                                      RpcCallback callback,
                                      RpcResult result) {
  if (!result.has_value()) {
    std::move(callback).Run(std::move(result));
    return;
  }
  if (method == "hosting.getStatus") {
    status_ = std::move(result->GetDict());
    UpdateKeepAlive();
    std::move(callback).Run(Ok(Status()));
    return;
  }
  if (method == "hosting.setEnabled" || method == "hosting.restore") {
    enabled_ = method == "hosting.restore" ||
               params.FindBool("enabled").value_or(false);
    stopped_ = false;
    PersistHosting(enabled_);
  } else if (method == "hosting.stop") {
    // This session only: the saved role stays, the keep-alive goes.
    stopped_ = true;
  }
  if (method.starts_with("hosting.")) {
    UpdateKeepAlive();
    Notify();
    PollStatus();
  } else if (method.starts_with("agentAccess.") &&
             method != "agentAccess.listClients") {
    Emit(profile_, "AgentAccessChanged", {});
  } else if (method == "vaults.bindContext" && profile_) {
    // Pin the instance accepted by the daemon before the next Hello.
    const auto* instance = result->GetDict().FindString("instanceId");
    if (!instance || instance->empty()) {
      std::move(callback).Run(Error("Could not verify the selected Identity"));
      return;
    }
    squishy_sync::BindContextToVault(profile_,
                                     *params.FindString("contextId"),
                                     *params.FindString("vaultId"), *instance);
  }
  std::move(callback).Run(std::move(result));
}

void SquishyHostController::Stop() {
  if (!profile_) {
    return;
  }
  auto call = sidecar::Translate("hosting.stop", {});
  Proxy("hosting.stop", std::move(*call),
        base::BindOnce(&SquishyHostController::OnProxied,
                       weak_factory_.GetWeakPtr(), "hosting.stop",
                       base::DictValue(), base::BindOnce(&LogFailure)));
}

// Status ---------------------------------------------------------------------

void SquishyHostController::UpdateKeepAlive() {
  // Hosting keeps the browser running with no windows, so peers and agents
  // keep reaching this device.
  const bool wanted = profile_ && enabled_ && !stopped_ && !shutting_down_ &&
                      has_sidecar() &&
                      !browser_shutdown::HasShutdownStarted() &&
                      !browser_shutdown::IsTryingToQuit();
  if (wanted && !keep_alive_) {
    profile_keep_alive_ = ScopedProfileKeepAlive::TryAcquire(
        profile_, ProfileKeepAliveOrigin::kBackgroundMode);
    if (profile_keep_alive_) {
      keep_alive_ = std::make_unique<ScopedKeepAlive>(
          KeepAliveOrigin::BACKGROUND_MODE_MANAGER,
          KeepAliveRestartOption::DISABLED);
    }
  } else if (!wanted && keep_alive_) {
    profile_keep_alive_.reset();
    keep_alive_.reset();
  }
}

base::DictValue SquishyHostController::Status() const {
  base::DictValue result = status_.Clone();
  result.Set("enabled", result.FindBool("enabled").value_or(enabled_));
  result.Set("running",
             ready_ && !stopped_ && result.FindBool("running").value_or(false));
  result.Set("localBackendRunning", ready_);
  result.Set("transportReady", ready_);
  result.Set("crashes", crashes_);
  if (has_sidecar()) {
    result.Set("mcpPort", port_);
  }
  if (!started_.is_null()) {
    result.Set("lastStartedAt", started_.InMillisecondsFSinceUnixEpoch());
  }
  if (!result.FindBool("running").value_or(false) ||
      !result.FindList("connectedDevices")) {
    result.Set("connectedDevices", base::ListValue());
  }
  return result;
}

void SquishyHostController::Notify() {
  Emit(profile_, "HostingStatusChanged",
       base::DictValue().Set("status", Status()));
}

}  // namespace squishy_shell
