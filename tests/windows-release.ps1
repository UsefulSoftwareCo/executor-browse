# Run in a fresh, disposable, signed-in standard user account on Windows 11.
param(
    [Parameter(Mandatory)][string]$Installer,
    [string]$PreviousInstaller,
    [ValidatePattern('^[A-Fa-f0-9]{40}$')][string]$ExpectedSignerThumbprint
)
$ErrorActionPreference = 'Stop'
$principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Use a standard Windows test account.'
}
$root = "$env:LOCALAPPDATA\Programs\Executor Browse"
$oldRoot = "$env:LOCALAPPDATA\Programs\Squishy Browser"
$profileDir = "$env:LOCALAPPDATA\squishy-browser\desktop\profile"
$registration = 'HKCU:\Software\Google\Chrome\NativeMessagingHosts\software.squishy.sq'
$uninstall = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\SquishyBrowser'
$programs = [Environment]::GetFolderPath('Programs')
$link = Join-Path $programs 'Executor Browse.lnk'
$legacyLink = Join-Path $programs 'Squishy Browser.lnk'
foreach ($path in @($root, $oldRoot, "$env:LOCALAPPDATA\squishy-browser", $registration, $uninstall, $link, $legacyLink)) {
    if (Test-Path -LiteralPath $path) { throw "Use a fresh account. Found $path" }
}
if ($env:SQ_DATA_DIR -or $env:SQ_PORT -or $env:SQUISHY_PROFILE -or $env:SQ_MASTER_KEY -or $env:SQ_TOKEN -or $env:SQ_BIN) {
    throw 'Remove browser configuration overrides from the test account.'
}

function Test-Signature([string]$Path) {
    $signature = Get-AuthenticodeSignature -LiteralPath $Path
    if ($signature.Status -ne 'Valid' -or !$signature.TimeStamperCertificate -or
        $signature.SignerCertificate.Thumbprint -ne $ExpectedSignerThumbprint) {
        throw "Expected a trusted, timestamped signature from the selected publisher on $Path"
    }
}

function Install-Browser([string]$Path, [switch]$Previous) {
    $info = (Get-Item -LiteralPath $Path).VersionInfo
    $script:app = if ($Previous -and [version]$info.FileVersion -lt [version]'0.7.10') {
        "$oldRoot\Application"
    } else { "$root\Application" }
    $script:exe = "$app\chrome.exe"
    $script:sq = "$app\sq.exe"
    $legacy = $Previous -and $info.ProductName -eq 'Squishy Browser'
    $expectedLink = if ($legacy) { $legacyLink } else { $link }
    if (!$legacy -and $info.ProductName -ne 'Executor Browse') { throw 'Unexpected Setup product name' }
    $setup = Start-Process -FilePath $Path -ArgumentList '/S' -PassThru
    if (!$setup.WaitForExit(180000) -or $setup.ExitCode -ne 0) { throw "Setup failed ($($setup.ExitCode))" }
    foreach ($item in @($exe, $sq, $expectedLink, $uninstall, "$app\resources\shell\index.html", "$app\Uninstall.exe")) {
        if (!(Test-Path -LiteralPath $item)) { throw "Missing $item" }
    }
    if ((Get-Item $registration).GetValue('') -ne "$app\software.squishy.sq.json") { throw 'Native host not registered' }
    $entry = Get-ItemProperty $uninstall
    if ($entry.DisplayName -ne $info.ProductName -or $entry.DisplayVersion -ne $info.FileVersion -or
        $entry.InstallLocation -ne $app) { throw 'Installed apps entry does not match Setup' }
    $shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut($expectedLink)
    if ($shortcut.TargetPath -ne $exe) { throw 'Unexpected Start shortcut target' }
    if (!$legacy) {
        if (Test-Path -LiteralPath $legacyLink) { throw 'Obsolete Start shortcut remains' }
        if ((Get-Item $exe).VersionInfo.ProductName -ne 'Executor Browse') { throw 'Unexpected browser name' }
    }
    if (!$Previous) {
        if ($entry.DisplayIcon -ne $exe -or $entry.UninstallString -ne ('"{0}\Uninstall.exe"' -f $app)) {
            throw 'Installed apps points to the wrong location'
        }
        $help = & $sq --help | Out-String
        if ($LASTEXITCODE -ne 0 -or $help -notmatch '^Executor Browse ' -or $help -match 'Squishy Browser') {
            throw 'Unexpected companion help'
        }
    }
    Write-Output "Installed $($entry.DisplayName) $($entry.DisplayVersion) in $app and verified Start shortcut"
}

function Start-Browser([switch]$Headless) {
    $flags = '--remote-debugging-port=0 --no-default-browser-check'
    if ($Headless) { $flags += ' --headless' }
    $script:browser = Start-Process -FilePath $exe -ArgumentList $flags -PassThru
    $until = (Get-Date).AddSeconds(60)
    do {
        if ($browser.HasExited) { throw "Browser exited during startup ($($browser.ExitCode))" }
        Start-Sleep -Milliseconds 500
        if (!(Test-Path "$profileDir\squishy\control.token")) { continue }
        try { $raw = & $sq status 2>$null } catch { continue }
        if ($LASTEXITCODE -ne 0) { continue }
        $state = $raw | ConvertFrom-Json
        if ($state.ok -and $state.sidecar -and $state.port -eq 7520 -and ($state.clients.clientKind -contains 'native')) {
            $script:node = $state.nodeId
            if (!$node) { throw 'Missing device identity' }
            Write-Output "Connected to native client and sidecar $($state.version) (headless=$Headless)"
            return
        }
    } while ((Get-Date) -lt $until)
    throw 'Timed out waiting for the native client and sidecar'
}

function Stop-Browser {
    $sidecars = @(Get-Process -Name sq -ErrorAction SilentlyContinue | Where-Object Path -eq $sq)
    if ($sidecars.Count -ne 1) { throw "Expected one sidecar, got $($sidecars.Count)" }
    $address = Get-Content -LiteralPath "$profileDir\DevToolsActivePort"
    $socket = New-Object Net.WebSockets.ClientWebSocket
    $timeout = [Threading.CancellationTokenSource]::new(10000)
    try {
        $url = [Uri]("ws://127.0.0.1:" + $address[0] + $address[1])
        $null = $socket.ConnectAsync($url, $timeout.Token).GetAwaiter().GetResult()
        $message = [ArraySegment[byte]]::new([Text.Encoding]::UTF8.GetBytes('{"id":1,"method":"Browser.close"}'))
        $null = $socket.SendAsync($message, 'Text', $true, $timeout.Token).GetAwaiter().GetResult()
        if (!$browser.WaitForExit(30000) -or $browser.ExitCode -ne 0) { throw 'Browser did not exit cleanly' }
    } finally {
        $socket.Dispose()
        $timeout.Dispose()
    }
    if (!$sidecars[0].WaitForExit(5000)) { throw 'Sidecar did not exit with its browser' }
    if (Get-Process -Name sq -ErrorAction SilentlyContinue | Where-Object Path -eq $sq) { throw 'Orphaned sidecar' }
}

function Test-BlockedSetup([string]$Path) {
    $setup = Start-Process -FilePath $Path -ArgumentList '/S' -PassThru
    if (!$setup.WaitForExit(30000) -or $setup.ExitCode -ne 1) {
        throw "Expected Setup to refuse the operation, got $($setup.ExitCode)"
    }
}

function Test-WindowsIntegration {
    Add-Type -AssemblyName System.Security
    $keyFile=Join-Path $profileDir 'squishy\master.key'
    $raw=[IO.File]::ReadAllBytes($keyFile)
    $key=[Security.Cryptography.ProtectedData]::Unprotect($raw,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)
    if($key.Length -ne 32 -or $raw.Length -le $key.Length){throw 'Unexpected Windows master key format'}
    [Array]::Clear($key,0,$key.Length)
    Remove-Variable key,raw
    Write-Output 'PASS DPAPI CurrentUser unprotect'

    $proc = New-Object System.Diagnostics.Process
    $proc.StartInfo.FileName=$sq
    $proc.StartInfo.Arguments='chrome-extension://ofifpnmjlonfihnbijmopbgdffliidoj/ --parent-window=0'
    $proc.StartInfo.UseShellExecute=$false
    $proc.StartInfo.RedirectStandardInput=$true
    $proc.StartInfo.RedirectStandardOutput=$true
    $proc.StartInfo.CreateNoWindow=$true
    $null=$proc.Start()
    $writer=[IO.BinaryWriter]::new($proc.StandardInput.BaseStream)
    $reader=[IO.BinaryReader]::new($proc.StandardOutput.BaseStream)
    $bytes=[Text.Encoding]::UTF8.GetBytes('{"type":"connect"}')
    $writer.Write([int32]$bytes.Length)
    $writer.Write($bytes)
    $writer.Flush()
    $writer.Close()
    $len=$reader.ReadUInt32()
    if($len -le 0 -or $len -gt 1048576){throw 'Invalid host frame'}
    $answer=[Text.Encoding]::UTF8.GetString($reader.ReadBytes($len))|ConvertFrom-Json
    if(!$answer.ok -or !$answer.token -or !$answer.identities -or $answer.port -ne 7520){throw 'Native host handshake failed'}
    Remove-Variable answer
    $reader.Close()
    if(!$proc.WaitForExit(6000) -or $proc.ExitCode -ne 0){throw 'Host did not close'}
    Write-Output 'PASS native messaging framed connect + identities'
}

function Test-Companion {
    $null = & $sq doctor
    if ($LASTEXITCODE -ne 0) { throw 'Doctor failed' }
    $request = '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
    $reply = $request | & $sq mcp | ConvertFrom-Json
    if ($reply.result.tools.name -notcontains 'browser_status') { throw 'MCP tools missing' }
    $url = 'http://127.0.0.1:7520/mcp'
    $code = curl.exe -s -o NUL -w '%{http_code}' $url
    if ($code -ne '401') { throw "Unauthenticated MCP returned $code" }
    $issued = & $sq tokens create windows-test | ConvertFrom-Json
    if (!$issued.clientId -or !$issued.token) { throw 'Token creation failed' }
    $headers = @{ Authorization = "Bearer $($issued.token)" }
    $reply = Invoke-RestMethod -Method Post -Uri $url -Headers $headers -ContentType 'application/json' -Body $request
    if ($reply.result.tools.name -notcontains 'browser_status') { throw 'HTTP MCP tools missing' }
    $null = & $sq tokens revoke $issued.clientId
    if ($LASTEXITCODE -ne 0) { throw 'Token revocation failed' }
    try {
        $null = Invoke-RestMethod -Method Post -Uri $url -Headers $headers -ContentType 'application/json' -Body $request
        throw 'Revoked token still works'
    } catch {
        if ([int]$_.Exception.Response.StatusCode -ne 401) { throw }
    }
    Write-Output 'Verified stdio and HTTP MCP, authentication and revocation'
}

if ($ExpectedSignerThumbprint) { Test-Signature $Installer }
if ($PreviousInstaller) {
    Install-Browser $PreviousInstaller -Previous
    $previousApp = $app
} else {
    Install-Browser $Installer
    if (Test-Path -LiteralPath $oldRoot) { throw 'Clean install created the old directory' }
}
Start-Browser
if ($PreviousInstaller) {
    Test-BlockedSetup $Installer
    Write-Output 'Verified upgrade refusal while the previous version is open'
}
$original = $node
$marker = [guid]::NewGuid().ToString()
Set-Content -LiteralPath "$profileDir\upgrade-test.txt" -Value $marker
Stop-Browser
if ($PreviousInstaller) {
    if ($previousApp -eq "$oldRoot\Application") {
        $destination = New-Item -ItemType Directory -Path "$root\Application"
        $probe = Join-Path $destination.FullName 'keep.txt'
        Set-Content -LiteralPath $probe -Value $marker
        Test-BlockedSetup $Installer
        if ((Get-Content -LiteralPath $probe) -ne $marker -or !(Test-Path -LiteralPath $exe) -or
            (Get-ItemProperty $uninstall).InstallLocation -ne $previousApp) {
            throw 'Blocked upgrade changed the existing installation or destination'
        }
        Remove-Item -LiteralPath $probe
        $destination.Delete()
        Write-Output 'Verified occupied destination refusal'
    }
    Install-Browser $Installer
    if ($previousApp -ne $app) {
        $alias = Get-Item -LiteralPath $previousApp
        if ($alias.LinkType -ne 'Junction' -or $alias.Target -notcontains $app) { throw 'Missing compatibility junction' }
        $help = & "$previousApp\sq.exe" --help | Out-String
        if ($LASTEXITCODE -ne 0 -or $help -notmatch '^Executor Browse ') { throw 'Old companion path failed' }
        if (!(Test-Path -LiteralPath "$previousApp\chrome.exe")) { throw 'Old shortcut target failed' }
        Write-Output 'Verified old shortcut and companion paths'
    }
    Test-BlockedSetup $PreviousInstaller
    Write-Output 'Verified downgrade protection'
}
if ((Get-Content "$profileDir\upgrade-test.txt") -ne $marker) { throw 'Lost profile during update' }
if ($ExpectedSignerThumbprint) {
    Get-ChildItem -LiteralPath $app -File -Recurse |
        Where-Object { $_.Extension -in '.exe', '.dll' } |
        ForEach-Object { Test-Signature $_.FullName }
    Write-Output 'Verified all installed Windows signatures'
}
Start-Browser
if ($node -ne $original) { throw 'Device identity changed during relaunch' }
Test-BlockedSetup $Installer
Write-Output 'Verified update refusal during use'
Test-WindowsIntegration
Test-Companion
Stop-Browser
Start-Browser -Headless
if ($node -ne $original) { throw 'Headless profile changed' }
Test-Companion
Stop-Browser
$proc = Start-Process "$app\Uninstall.exe" -ArgumentList '/S' -Wait -PassThru
if ($proc.ExitCode -ne 0) { throw 'Uninstaller failed' }
foreach ($item in @($root, $oldRoot, $link, $legacyLink, $registration, $uninstall)) {
    if (Test-Path -LiteralPath $item) { throw "Uninstall left $item" }
}
if ((Get-Content "$profileDir\upgrade-test.txt") -ne $marker) { throw 'Uninstall removed profile data' }
Write-Output 'Verified uninstall and profile preservation'
