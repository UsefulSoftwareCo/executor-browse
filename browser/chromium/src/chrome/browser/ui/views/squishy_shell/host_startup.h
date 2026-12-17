// Copyright 2026 The Malleable Authors
// Use of this source code is governed by the MIT license in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_HOST_STARTUP_H_
#define CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_HOST_STARTUP_H_

#include <optional>

#include "base/command_line.h"
#include "base/files/file_path.h"

namespace squishy_shell {

// The installation directory of a packaged Squishy Browser:
// <app data>/squishy-browser/{desktop,server}. The server installation is
// used by headless services (--headless or --server).
base::FilePath HostInstallation(const base::CommandLine& command);

// Host-managed profiles (on macOS, headless only): --user-data-dir, else
// $SQUISHY_PROFILE, else the config's userDataDir for a new desktop
// installation, else <installation>/profile. Under a Chromium UserDataDir
// policy (Windows) only that directory; an empty path when the command asks
// for another.
base::FilePath HostProfile(const base::CommandLine& command,
                           const base::FilePath& installation);

// Called by ChromeMain (squishy-runtime.patch) in the browser process before
// headless mode picks a temporary profile. For a packaged browser (one with
// a bundled `sq` sidecar) it selects any host-managed profile, maps the
// service form (`run`, --server) onto Chromium's switches, and refuses the
// sync switches the sidecar owns. Returns an exit code to stop startup, or
// nullopt to continue. The sidecar itself starts later
// (SquishyHostController).
std::optional<int> PrepareHostStartup(base::CommandLine& command);

}  // namespace squishy_shell

#endif  // CHROME_BROWSER_UI_VIEWS_SQUISHY_SHELL_HOST_STARTUP_H_
