// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_SQUISHY_HOST_CONTROLLER_H_
#define CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_SQUISHY_HOST_CONTROLLER_H_

#include <memory>
#include <optional>
#include <string>

#include "base/callback_list.h"
#include "base/files/file_path.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/threading/sequence_bound.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "base/values.h"
#include "chrome/browser/profiles/profile_observer.h"
#include "chrome/browser/ui/views/squishy_shell/shell_types.h"
#include "chrome/browser/ui/views/squishy_shell/squishy_sidecar.h"

class ScopedKeepAlive;
class ScopedProfileKeepAlive;
class Profile;

namespace squishy_shell {
class SquishyShellHost;
class SidecarProcess;

// Runs the bundled Rust `sq` daemon as Squishy Browser's sidecar and is the
// shell's way to it.
//
//  - Before the browser's threads start it picks the sidecar's data
//    directory and loopback port, loads or creates the bearer token in
//    <data dir>/control.token (0600) and points the sync client
//    (--malleable-sync-url, malleable_config's local credentials) at the
//    sidecar's /v1/client/ws. The token is never on any command line.
//  - It launches `sq serve --sidecar ...` and supervises it: a crash restarts
//    it with backoff (1 s to 30 s), and it is terminated (SIGTERM, then
//    SIGKILL after 3 s) when the app terminates. It outlives a destroyed
//    profile, so closing the last window on macOS (the app stays in the
//    Dock) and reopening it reattaches to the same sidecar.
//  - Settings RPCs (hosting.*, agentAccess.*, vaults.*, conflicts.*) are
//    validated and proxied to the sidecar's /v1 API with
//    `Authorization: Bearer <token>` (sidecar::Translate()).
//  - While hosting is enabled the browser keeps running without windows, as
//    a background app, so peers and agents keep reaching this device.
class SquishyHostController : public ProfileObserver {
 public:
  SquishyHostController();
  SquishyHostController(const SquishyHostController&) = delete;
  SquishyHostController& operator=(const SquishyHostController&) = delete;
  ~SquishyHostController() override;

  static SquishyHostController* Get();
  static void RegisterMethods(SquishyShellHost* host, MethodTable& methods);

  // Launches the sidecar once the main message loop runs. Idempotent.
  void StartSidecar();
  // Attaches the primary regular profile (hosting keep-alive, events).
  void Init(Profile* profile);
  // The primary profile was destroyed (macOS keeps the app in the Dock) and
  // is being created again.
  bool ShouldReattach(Profile* profile) const;
  bool enabled() const { return enabled_; }
  // Stops hosting for this session (the Squishy menu's Stop Hosting).
  void Stop();

  bool has_sidecar() const { return !binary_.empty(); }
  int port() const { return port_; }

 private:
  using Reply =
      base::OnceCallback<void(int status, std::optional<std::string>)>;

  // ProfileObserver:
  void OnProfileWillBeDestroyed(Profile* profile) override;
  void Shutdown();

  // Supervision.
  void Launch();
  void OnLaunched(uint64_t generation, bool launched);
  void PollExit();
  void OnExited(uint64_t generation, int exit_code);
  void ScheduleRestart();
  void ProbeHealth();
  void PollStatus();
  void OnStatus(int status, std::optional<std::string> body);

  // The sidecar's /v1 API.
  void Request(sidecar::HttpCall call, Reply reply);
  void Invoke(SquishyShellHost* host,
              std::string method,
              const base::DictValue& params,
              RpcCallback callback);
  void Proxy(std::string method,
             sidecar::HttpCall call,
             base::OnceCallback<void(RpcResult)> callback);
  void OnProxied(std::string method,
                 base::DictValue params,
                 RpcCallback callback,
                 RpcResult result);

  void UpdateKeepAlive();
  base::DictValue Status() const;
  void Notify();
  void NotifyAgentAccessChanged();

  // Sidecar configuration, fixed for the browser's lifetime.
  base::FilePath binary_;
  base::FilePath data_dir_;
  base::FilePath token_file_;
  std::string token_;
  int port_ = sidecar::kDefaultPort;

  // The running sidecar, owned on its own blocking sequence.
  base::SequenceBound<SidecarProcess> process_;
  bool launching_ = false;
  uint64_t generation_ = 0;
  bool ready_ = false;
  int crashes_ = 0;
  base::Time started_;
  base::TimeDelta health_delay_;
  base::OneShotTimer restart_timer_;
  base::RepeatingTimer exit_timer_;
  base::OneShotTimer health_timer_;
  base::RepeatingTimer status_timer_;
  // The sidecar's last GET /v1/hosting/status, public fields only.
  base::DictValue status_;
  bool shutting_down_ = false;

  // Hosting.
  bool enabled_ = false;
  // hosting.stop: this session only, the saved role is unchanged.
  bool stopped_ = false;
  raw_ptr<Profile> profile_ = nullptr;
  base::FilePath primary_profile_path_;
  std::unique_ptr<ScopedKeepAlive> keep_alive_;
  std::unique_ptr<ScopedProfileKeepAlive> profile_keep_alive_;
  base::CallbackListSubscription agent_access_subscription_;
  base::CallbackListSubscription terminating_;

  // Survives profile destruction: supervision and RPCs.
  base::WeakPtrFactory<SquishyHostController> weak_factory_{this};
};

}  // namespace squishy_shell

#endif  // CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_SQUISHY_HOST_CONTROLLER_H_
