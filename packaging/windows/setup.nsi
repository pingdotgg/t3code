Unicode True
RequestExecutionLevel user
Name "T-Infinity"
SetCompressor zlib
!ifdef SANDBOX
  !define ROOT "${SANDBOX}"
  OutFile "${BASE}\Sandbox.exe"
!else
  !define ROOT "$LOCALAPPDATA\T-Infinity"
  OutFile "${BASE}\T-Infinity-Setup.exe"
!endif
!define KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\T-Infinity"
LicenseData "..\..\LICENSE"
LicenseText "Install T-Infinity for this Windows user. Close existing T-Infinity sessions before upgrading. Node.js with npm, Git, and internet access are required. Upgrades replace the application files and preserve the separate profile."
Page license
Page instfiles
UninstPage uninstConfirm
UninstPage instfiles
!macro CleanApp
  InitPluginsDir
  SetOutPath "$INSTDIR"
  File "/oname=$PLUGINSDIR\cleanup.cjs" "cleanup.cjs"
  nsExec::ExecToLog /TIMEOUT=600000 '"node.exe" "$PLUGINSDIR\cleanup.cjs"'
  Pop $0
  StrCmp $0 0 +3
  MessageBox MB_OK|MB_ICONSTOP "Close T-Infinity, verify Node.js is installed and try again." /SD IDOK
  Abort
!macroend

Section
  StrCpy $INSTDIR "${ROOT}"
  SetShellVarContext current
  nsExec::ExecToStack '"$SYSDIR\where.exe" npm.cmd'
  Pop $0
  Pop $1
  StrCmp $0 0 +3
  MessageBox MB_OK|MB_ICONSTOP "Install Node.js with npm before installing T-Infinity." /SD IDOK
  Abort
  nsExec::ExecToStack '"$SYSDIR\where.exe" git.exe'
  Pop $0
  Pop $1
  StrCmp $0 0 +3
  MessageBox MB_OK|MB_ICONSTOP "Install Git for Windows before installing T-Infinity." /SD IDOK
  Abort
  IfFileExists "$INSTDIR\app\.tinfinity-installed" upgrade
  IfFileExists "$INSTDIR\app\*.*" 0 ready
  MessageBox MB_OK|MB_ICONSTOP "Installation folder is already in use." /SD IDOK
  Abort
upgrade:
  !insertmacro CleanApp
ready:
  InitPluginsDir
  SetOutPath "$PLUGINSDIR"
  File "${BASE}\app.tar"
  SetOutPath "$INSTDIR\app"
  FileOpen $0 "$INSTDIR\app\.tinfinity-installed" w
  FileWrite $0 "T-Infinity"
  FileClose $0
  nsExec::ExecToLog '"$SYSDIR\tar.exe" -xf "$PLUGINSDIR\app.tar"'
  Pop $0
  StrCmp $0 0 +3
  MessageBox MB_OK|MB_ICONSTOP "Could not unpack T-Infinity. Check disk space and Windows tar availability." /SD IDOK
  Abort
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  !ifdef SANDBOX
    CreateShortcut "$INSTDIR\T-Infinity.lnk" "$INSTDIR\app\Start T-Infinity.cmd"
  !else
    CreateShortcut "$SMPROGRAMS\T-Infinity.lnk" "$INSTDIR\app\Start T-Infinity.cmd"
    WriteRegStr HKCU "${KEY}" "DisplayName" "T-Infinity"
    WriteRegStr HKCU "${KEY}" "InstallLocation" "$INSTDIR"
    WriteRegStr HKCU "${KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
    WriteRegDWORD HKCU "${KEY}" "NoModify" 1
    WriteRegDWORD HKCU "${KEY}" "NoRepair" 1
  !endif
  MessageBox MB_OK "Open T-Infinity from Start. First launch downloads dependencies. Open your private pairing URL in Chrome or Edge." /SD IDOK
SectionEnd

Section "Uninstall"
  StrCpy $INSTDIR "${ROOT}"
  SetShellVarContext current
  SetOutPath "$INSTDIR"
  IfFileExists "$INSTDIR\app\.tinfinity-installed" 0 missing
  !insertmacro CleanApp
missing:
  !ifdef SANDBOX
    Delete "$INSTDIR\T-Infinity.lnk"
  !else
    Delete "$SMPROGRAMS\T-Infinity.lnk"
    DeleteRegKey HKCU "${KEY}"
  !endif
  Delete "$INSTDIR\Uninstall.exe"
  SetOutPath "$TEMP"
  RMDir "$INSTDIR"
SectionEnd
