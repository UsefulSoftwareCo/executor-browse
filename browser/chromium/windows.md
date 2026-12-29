# Executor Browse for Windows 11 x64

Setup installs the browser, shell and Rust companion for the current Windows
account. It adds a Start menu shortcut, an Installed apps entry and a Chrome
Native Messaging registration. The ZIP contains the same runtime without the
registration. Setup installs to
`%LOCALAPPDATA%\Programs\Executor Browse\Application`. When upgrading an
older installation, Setup leaves an NTFS junction at the previous application
path so existing shortcuts and MCP commands still work. It updates the Start
shortcut and the `software.squishy.sq` registration to use the new path.
See [START-HERE.txt](windows-start.txt) for PowerShell, MCP, pairing and
removal instructions.

Use a local NTFS drive and a standard Windows account. The default browser
profile is `%LOCALAPPDATA%\squishy-browser\desktop\profile`. The bundled
`sq.exe` uses its `squishy` subdirectory and the browser's loopback port
7520. Keep `SQ_DATA_DIR` and `SQ_PORT` consistent between the browser and
CLI when overriding these defaults. For an explicit `--user-data-dir` or
a managed Chromium `UserDataDir` policy, set `SQ_DATA_DIR` for the CLI to
the corresponding absolute companion directory. The policy takes priority
over the requested profile.

Windows DPAPI protects the companion's local master key. Keep the profile
private to its original Windows account. Start from a signed-in desktop,
including for headless use. Key-only remote logins may lack DPAPI access.
Keep the Chromium sandbox enabled. These builds have Google Safe Browsing
turned off.

## Build

Use a short working path with at least 150 GB free. Follow Chromium's
[Windows prerequisites](https://chromium.googlesource.com/chromium/src/+/156.0.8078.159/docs/windows_build_instructions.md)
for Visual Studio, the C++ workload, ATL/MFC, SDK and Debugging Tools.
Set `DEPOT_TOOLS_WIN_TOOLCHAIN=0` when using local Visual Studio. Sync
[the pinned version](chromium_version.txt) with Windows dependencies and
hooks. Use LF line endings. Run the patcher from Git Bash with GNU patch
on PATH against an unmodified checkout.

```bash
browser/chromium/tools/apply-and-verify.sh /c/src/chromium/src
```

Install Rust, Bun, Python 3.11+ and NSIS 3 with amd64-unicode support.
From a developer PowerShell at the repository root, run each command
successfully before proceeding.

```powershell
$src = 'C:\src\chromium\src'
$out = Join-Path $src 'out\Squishy'
New-Item -ItemType Directory -Force $out
Copy-Item browser\chromium\args\win-release.gn "$out\args.gn"
Push-Location $src
gn gen out/Squishy --fail-on-unused-args
autoninja -C out/Squishy chrome squishy_host_unittests
Pop-Location
& "$out\squishy_host_unittests.exe"
bun install --frozen-lockfile
bun run test:shell
Push-Location browser\shell
bun run build
Pop-Location
cargo test --locked --release --lib --bin sq
$sq = python -B release\sq\version.py
$copy = Join-Path $env:TEMP "sq-$sq"
$target = Join-Path $PWD 'target'
git archive -o "$copy.zip" HEAD
Expand-Archive -Force "$copy.zip" $copy
Push-Location $copy
python -B release\sq\version.py --stamp $sq
cargo build --locked --release --bin sq --target-dir $target
Pop-Location
python -B browser\chromium\tools\test_package_windows.py
```

Run the Windows tests as a standard user. Use a test account with
unprivileged symbolic links available for the Python link checks.
The runtime needs no developer tools. Keep the assembly manifest beside
`chrome.exe` so Windows can load `chrome_elf.dll`.

An incremental build can miss an icon change in the Windows resource
compiler. If the packager reports a stale product icon, update the timestamps
on `chrome/app/chrome_exe.rc` and `chrome/app/chrome_dll.rc` in the patched
Chromium tree and rebuild `chrome`. The packager checks each icon size in
both `chrome.exe` and `chrome.dll`.

## Package and sign

Use a clean output directory. For a signed release, put Windows SDK
SignTool on PATH and set `SQUISHY_SIGNING_THUMBPRINT` to the thumbprint of
the authorized code-signing certificate in the user's certificate store.
The private key stays with its provider. SignTool signs staged executables
and DLLs, and NSIS signs the generated uninstaller and Setup. Signatures
use SHA-256 with RFC 3161 timestamps. A signing failure stops packaging.

```powershell
$version = '0.7.10'
$base = "Executor-Browse-$version-win-x64"
$dest = Join-Path $PWD "dist\windows-$version"
New-Item -ItemType Directory $dest -ErrorAction Stop
$sign = @('--certificate', $env:SQUISHY_SIGNING_THUMBPRINT)
$hashes = python -B browser\chromium\tools\package_windows.py $out "$dest\$base.zip" `
    --sidecar target\release\sq.exe --installer-version $version `
    --installer "$dest\Executor-Browse-Setup.exe" @sign
if ($LASTEXITCODE -ne 0) { throw 'Packaging failed' }
$hashes | Set-Content "$dest\SHA256SUMS" -Encoding ascii
```

Set the Windows release version independently when reusing a previously
verified companion. If omitted, the packager takes the version from
`Cargo.toml`. Stage `Executor-Browse-Setup.exe` directly. The site builder preserves
the existing Windows filename in the signed catalog.

For a **private unsigned test build** set `$sign = @('--unsigned')` before invoking
the packager. Keep the build private. For distribution, verify the publisher,
timestamp and trust chain on a clean Windows machine, including the installed
uninstaller. Validate both SHA-256 entries and test the exact signed files.

## Verify and update

Use a fresh disposable Windows 11 account. The lifecycle test refuses an
existing profile or installation. It installs, checks the native client and
sidecar, relaunches, exercises HTTP and stdio MCP with revocation, checks
headless startup, CurrentUser DPAPI, the native messaging handshake and
running-app protection, then uninstalls and verifies profile preservation.

```powershell
.\tests\windows-release.ps1 -Installer "$dest\Executor-Browse-Setup.exe"
```

For a signed build, pass `-ExpectedSignerThumbprint $env:SQUISHY_SIGNING_THUMBPRINT`
to check trust, publisher and timestamp on Setup and every installed EXE
and DLL, including the uninstaller.

Repeat in another fresh account with `-PreviousInstaller` set to the previous
Setup executable to cover in-place upgrades. Also verify that Setup refuses
a running browser or a downgrade. Check the renderer sandbox and confirm that
the Chrome extension can connect. Use synthetic data to test pairing, code
reuse rejection and sync with a second machine on a private network.

Updates are manual. With sync on, closing the last window leaves Executor Browse
running so paired devices can still reach it. Open Executor Browse again from
Start, open Settings, click the Sync switch and choose **Pause until
restart**. Then close all browser windows and companion commands before
updating or uninstalling. Sync resumes the next time you open Executor Browse.

Run the newer verified installer. Setup stages the complete replacement before
switching application directories. It keeps profile data outside the program
directory. A ZIP upgrade uses a fresh extraction directory.
