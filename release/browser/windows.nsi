Target amd64-unicode
Unicode true
RequestExecutionLevel user
ManifestDPIAware true
!include MUI2.nsh
!include x64.nsh
!include WinVer.nsh
!include WordFunc.nsh
!define PRODUCT "Executor Browse"
; Retain the per-user path and registration keys across the rename.
!define APP "$LOCALAPPDATA\Programs\Squishy Browser"
!define UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\SquishyBrowser"
!define HOST_KEY "Software\Google\Chrome\NativeMessagingHosts\software.squishy.sq"
!define HOST "$INSTDIR\Application\software.squishy.sq.json"
Name "${PRODUCT}"
OutFile "${OUTPUT}"
InstallDir "${APP}"
BrandingText "${PRODUCT} ${VERSION}"
SetCompressor /SOLID lzma
SetCompressorDictSize 32
VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "${PRODUCT}"
VIAddVersionKey "CompanyName" "Useful Software Company"
VIAddVersionKey "FileDescription" "${PRODUCT} Setup"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "LegalCopyright" "Copyright 2026 Useful Software Company"

!ifdef CERTIFICATE
!define SIGN 'signtool.exe sign /sha1 ${CERTIFICATE} /fd SHA256 /tr http://timestamp.digicert.com /td SHA256'
!uninstfinalize '${SIGN} "%1"' = 0
!finalize '${SIGN} "%1"' = 0
!endif

!define MUI_ICON "..\..\browser\chromium\branding\chromium.ico"
!define MUI_UNICON "${MUI_ICON}"
!define MUI_WELCOMEFINISHPAGE_BITMAP "windows-welcome.bmp"
!define MUI_WELCOMEPAGE_TITLE "Install ${PRODUCT}"
!define MUI_WELCOMEPAGE_TEXT "Setup installs ${PRODUCT} and its companion for your Windows account.$\r$\n$\r$\nIf you're updating, close ${PRODUCT} first. Your profile and synced data stay on this PC."
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN "$INSTDIR\Application\chrome.exe"
!define MUI_FINISHPAGE_RUN_TEXT "Open ${PRODUCT}"
!insertmacro MUI_PAGE_FINISH
!define MUI_UNCONFIRMPAGE_TEXT_TOP "Remove ${PRODUCT} and its companion? Your profile and synced data will stay on this PC."
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

!macro fail message
  MessageBox MB_OK|MB_ICONSTOP "${message}" /SD IDOK
  SetErrorLevel 1
  Abort
!macroend

!macro initialize
  SetShellVarContext current
  SetRegView 64
  StrCpy $INSTDIR "${APP}"
  System::Call 'kernel32::CreateMutexW(p 0, i 0, w "Local\SquishyBrowserSetup") p.r0 ?e'
  Pop $1
  ${If} $0 == 0
  ${OrIf} $1 == 183
    !insertmacro fail "Another copy of Setup is running."
  ${EndIf}
!macroend

Function .onInit
  !insertmacro initialize
  ${IfNot} ${IsNativeAMD64}
  ${OrIfNot} ${AtLeastWin11}
    !insertmacro fail "This build requires Windows 11 on an x64 PC."
  ${EndIf}
  ReadRegStr $0 HKCU "${UNINSTALL_KEY}" "DisplayVersion"
  ${If} $0 != ""
    ${VersionCompare} "$0" "${VERSION}" $1
    ${If} $1 == 1
      !insertmacro fail "A newer version of ${PRODUCT} is already installed."
    ${EndIf}
  ${EndIf}
FunctionEnd

Function un.onInit
  !insertmacro initialize
FunctionEnd

!macro checkClosed file
  ${If} ${FileExists} "$INSTDIR\Application\${file}"
    System::Call 'kernel32::CreateFileW(w "$INSTDIR\Application\${file}", i 0x10000, i 0, p 0, i 3, i 0, p 0) p.r0'
    ${If} $0 == -1
      !insertmacro fail "Close ${PRODUCT} and any running sq commands, then try again."
    ${EndIf}
    System::Call 'kernel32::CloseHandle(p r0)'
  ${EndIf}
!macroend

!macro checkApp
  ${If} ${FileExists} "$INSTDIR\Application\*.*"
  ${AndIfNot} ${FileExists} "$INSTDIR\Application\.squishy-install"
    !insertmacro fail "The installation folder belongs to another application."
  ${EndIf}
  !insertmacro checkClosed chrome.exe
  !insertmacro checkClosed chrome.dll
  !insertmacro checkClosed sq.exe
!macroend

Section "${PRODUCT}"
  !insertmacro checkApp
  ${If} ${FileExists} "$INSTDIR\Previous\*.*"
  ${OrIf} ${FileExists} "$INSTDIR\Staging\*.*"
    !insertmacro fail "Setup found an unfinished installation in $INSTDIR. Check that folder before continuing."
  ${EndIf}
  ClearErrors
  SetOutPath "$INSTDIR\Staging"
  File /r "${SOURCE}\*"
  WriteUninstaller "$INSTDIR\Staging\Uninstall.exe"
  WriteINIStr "$INSTDIR\Staging\.squishy-install" "Squishy" "Version" "${VERSION}"
  SetOutPath "$INSTDIR"
  IfErrors failed
  ${If} ${FileExists} "$INSTDIR\Application\.squishy-install"
    Rename "$INSTDIR\Application" "$INSTDIR\Previous"
    IfErrors failed
  ${EndIf}
  Rename "$INSTDIR\Staging" "$INSTDIR\Application"
  ${If} ${Errors}
    Rename "$INSTDIR\Previous" "$INSTDIR\Application"
    Goto failed
  ${EndIf}
  ${If} ${FileExists} "$INSTDIR\Previous\.squishy-install"
    RMDir /r "$INSTDIR\Previous"
  ${EndIf}
  SetOutPath "$INSTDIR\Application"
  ClearErrors
  CreateShortcut "$SMPROGRAMS\${PRODUCT}.lnk" "$INSTDIR\Application\chrome.exe"
  ${IfNot} ${Errors}
    ReadRegStr $0 HKCU "${UNINSTALL_KEY}" "DisplayName"
    ${If} $0 == "Squishy Browser"
      Delete "$SMPROGRAMS\Squishy Browser.lnk"
    ${EndIf}
  ${EndIf}
  ReadRegStr $0 HKCU "${HOST_KEY}" ""
  ${If} $0 == ""
  ${OrIf} $0 == "${HOST}"
    WriteRegStr HKCU "${HOST_KEY}" "" "${HOST}"
  ${EndIf}
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayName" "${PRODUCT}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "Publisher" "Useful Software Company"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "InstallLocation" "$INSTDIR\Application"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayIcon" "$INSTDIR\Application\chrome.exe"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "UninstallString" '"$INSTDIR\Application\Uninstall.exe"'
  WriteRegStr HKCU "${UNINSTALL_KEY}" "QuietUninstallString" '"$INSTDIR\Application\Uninstall.exe" /S'
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoRepair" 1
  Goto done
failed:
  RMDir /r "$INSTDIR\Staging"
  !insertmacro fail "Setup could not replace the application. Check free disk space and close ${PRODUCT} before trying again."
done:
SectionEnd

Section "Uninstall"
  !insertmacro checkApp
  ReadRegStr $0 HKCU "${HOST_KEY}" ""
  ${If} $0 == "${HOST}"
    DeleteRegKey HKCU "${HOST_KEY}"
  ${EndIf}
  Delete "$SMPROGRAMS\${PRODUCT}.lnk"
  DeleteRegKey HKCU "${UNINSTALL_KEY}"
  SetOutPath "$TEMP"
  ${If} ${FileExists} "$INSTDIR\Application\.squishy-install"
    RMDir /r "$INSTDIR\Application"
  ${EndIf}
  RMDir "$INSTDIR"
SectionEnd
