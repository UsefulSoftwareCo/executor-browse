# Squishy Browser for Windows x64

This experimental port targets Windows 11 x64 on a local NTFS drive.
The Linux cross-build passed host tests and packaged desktop and headless
checks as a standard user on Windows 11 Enterprise 25H2 (build 26200) and
Windows Server 2022 x64. Pairing with Linux worked in both host roles on an
isolated Windows Server test network. A live Windows Tailscale connection
still needs verification. The portable ZIP has no installer, signing,
update service or login registration.

## Build

Use a short working path with at least 150 GB free. Follow Chromium's
[Windows prerequisites](https://chromium.googlesource.com/chromium/src/+/156.0.8078.47/docs/windows_build_instructions.md)
for Visual Studio 2026, Desktop development with C++, ATL/MFC, Windows SDK
10.0.28000.2270 and SDK Debugging Tools. Set `DEPOT_TOOLS_WIN_TOOLCHAIN=0`
for a local Visual Studio installation. Sync the Chromium version in
[chromium_version.txt](chromium_version.txt) with Windows dependencies and
hooks before applying Squishy. Use LF line endings. Run the patcher from
Git Bash with GNU patch on PATH, on an unmodified checkout.

```bash
browser/chromium/tools/apply-and-verify.sh /c/src/chromium/src
```

In a developer PowerShell from the Squishy repository, use the same web
bundle build as the [other desktop targets](../../release/browser/README.md).
The host and shell go in separate directories. The packaged browser has no
Node, Bun, Go, Python or standalone SQLite runtime dependency.

```powershell
$src = 'C:\src\chromium\src'
$out = Join-Path $src 'out\Squishy'
New-Item -ItemType Directory -Force $out
Copy-Item browser\chromium\args\win-release.gn "$out\args.gn"
Push-Location $src
gn gen out/Squishy --fail-on-unused-args
autoninja -C out/Squishy chrome squishy_host_unittests
Pop-Location
python -B browser\chromium\tools\test_package_windows.py
& "$out\squishy_host_unittests.exe"
python -B browser\chromium\tools\package_windows.py $out .\squishy-windows-x64.zip
```

Run the tests and browser as a standard user. The link tests require Windows
Developer Mode for unprivileged symbolic links. Keep Chromium's sandbox on.
The package builder checks the patch stamp, non-component release settings,
x64 images, versioned assembly manifest, web entry points and license notices
before replacing the ZIP. Keep the manifest beside `chrome.exe` so Windows
can locate `chrome_elf.dll`.

## Run and verify

The ZIP includes [START-HERE.txt](windows-start.txt) beside `chrome.exe`.
It covers desktop and headless launch, PowerShell, MCP, pairing and updates.

Use a fresh Windows test account. Extract the archive to a writable location
owned by that account. Open `Squishy Browser\chrome.exe` directly. Check that
tabs, drag regions, the top resize border, maximize, restore and close work,
then toggle stock chrome and back. Check the process sandbox in
`chrome://sandbox`. Close the desktop browser before trying headless mode.

Start Squishy from a signed-in Windows desktop, even for headless use. A
key-only OpenSSH login can lack access to Windows Data Protection (DPAPI).
If `host status` reports `cookieEncryptionAvailable: false`, cookies can be
lost on restart. Quit Squishy, launch it under that account from the desktop
and recheck status before signing in to sites. A remote agent can use a
private SSH tunnel to the running browser’s loopback MCP port. Keep the same
port at both ends and use a token from that browser.

PowerShell waits for a GUI program when its output is piped. From the extracted
directory, use a second terminal for control commands while the host runs.

```powershell
.\chrome.exe run --headless | Out-Host
```

```powershell
.\chrome.exe host status --headless | Out-Host
.\chrome.exe mcp token list --headless | Out-Host
curl.exe -i http://127.0.0.1:7520/mcp
```

The unauthenticated request must receive 401. Verify token creation and
revocation against a test MCP client. Verify pairing on two isolated test
accounts on a private LAN or VPN following the [host commands](../../release/browser/updater/updater/README.md).
Check that a consumed code cannot be reused. Keep credentials out of logs.

On managed Windows devices both the early executable and browser use
`SOFTWARE\Policies\Chromium\UserDataDir` (machine policy before user policy).
Squishy keeps its own product identity and profile by default. A policy path
overrides that default. Explicit profiles must match it and must be private
to the current user. Use a dedicated profile for testing and never point it
at a profile in use by another browser.

When testing bundled headless and CLI startup, assign a disposable `TEMP` and
`TMP` directory and verify repeated invocations leave no `HeadlessSquishy Browser*`
directories there. The executable removes host credentials before starting
Crashpad synchronously, then restores them for host startup. Use only
synthetic test values when checking inheritance. On a fresh test account,
run `.\chrome.exe --help | Out-Host` and check that Crashpad initializes
without a pipe error. Its default database lives under
`%LOCALAPPDATA%\Squishy Browser\User Data\Crashpad`, separate from the host
profile selected later in startup.

The default installation is `%LOCALAPPDATA%\squishy-browser\desktop`. Chromium
uses its `profile` directory by default. `SQUISHY_PROFILE` and
`BROWSER_DATA_DIR` must be absolute local paths. `MALLEABLE_CONFIG` selects
the config file. Otherwise the existing XDG or home-directory lookup applies.
Use matching profile and host directory variables for the browser and CLI.

Windows uses an exclusive open handle for each lock, and private ACLs on
the installation, host data and token files. Use paths owned by your account,
with no junctions or symbolic links and no grants to other users. System and
the local Administrators group are allowed. The `control.sock` path must fit
in a Windows AF_UNIX address (under 108 bytes in UTF-8). No TCP control port
is exposed. The encrypted sync listener binds one active private IPv4
address (RFC 1918 or 100.64.0.0/10). To select an interface explicitly,
use `host enable --host-ip IP` or choose the host address in Settings.
