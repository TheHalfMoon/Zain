!include "StrFunc.nsh"
!ifdef BUILD_UNINSTALLER
  ${UnStrRep}
  !define ZainStrRep '${UnStrRep}'
!else
  ${StrRep}
  !define ZainStrRep '${StrRep}'
!endif

!macro customAppRunningMessages
  Push $0
  Push $1
  ${If} $IsPowerShellAvailable == 0
    System::Call 'kernel32::SetEnvironmentVariable(t "ZAIN_INSTALL_DIR", t "$INSTDIR")'
    nsExec::ExecToStack `"$PowerShellPath" -NoProfile -NonInteractive -C "Get-CimInstance -ClassName Win32_Process | Where-Object { $$_.ExecutablePath -and [IO.Path]::GetDirectoryName($$_.ExecutablePath) -eq $$env:ZAIN_INSTALL_DIR } | ForEach-Object { [IO.Path]::GetFileNameWithoutExtension($$_.ExecutablePath) } | Where-Object { $$_ -in 'Zain', 'Zain', 'Zain' } | Select-Object -First 1 | ForEach-Object { [Console]::Write($$_) }"`
    Pop $0
    Pop $1
    System::Call 'kernel32::SetEnvironmentVariable(t "ZAIN_INSTALL_DIR", p 0)'
    ${If} $0 == 0
      ${If} $1 == "Zain"
      ${OrIf} $1 == "Zain"
      ${OrIf} $1 == "Zain"
        ${ZainStrRep} $appRunningMessage $appRunningMessage "${PRODUCT_NAME}" $1
        ${ZainStrRep} $appClosingMessage $appClosingMessage "${PRODUCT_NAME}" $1
        ${ZainStrRep} $appCannotBeClosedMessage $appCannotBeClosedMessage "${PRODUCT_NAME}" $1
      ${EndIf}
    ${EndIf}
  ${EndIf}
  Pop $1
  Pop $0
!macroend

!macro customInstall
  !ifndef DO_NOT_CREATE_START_MENU_SHORTCUT
    ${IfNot} ${FileExists} "$newStartMenuLink"
      !insertmacro createMenuDirectory
      CreateShortCut "$newStartMenuLink" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
      ClearErrors
      WinShell::SetLnkAUMI "$newStartMenuLink" "${APP_ID}"
    ${EndIf}
  !endif
  ; zain:// deep links (Windows NSIS does not emit these from electron-builder protocols alone).
  WriteRegStr SHELL_CONTEXT "Software\Classes\zain" "" "URL:Zain Protocol"
  WriteRegStr SHELL_CONTEXT "Software\Classes\zain" "URL Protocol" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\zain\DefaultIcon" "" "$appExe,0"
  WriteRegStr SHELL_CONTEXT "Software\Classes\zain\shell\open\command" "" '"$appExe" "%1"'
  WriteRegStr SHELL_CONTEXT "Software\Classes\zain-dev" "" "URL:Zain Dev Protocol"
  WriteRegStr SHELL_CONTEXT "Software\Classes\zain-dev" "URL Protocol" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\zain-dev\DefaultIcon" "" "$appExe,0"
  WriteRegStr SHELL_CONTEXT "Software\Classes\zain-dev\shell\open\command" "" '"$appExe" "%1"'
!macroend

!macro customUnInstall
  DeleteRegKey SHELL_CONTEXT "Software\Classes\zain"
  DeleteRegKey SHELL_CONTEXT "Software\Classes\zain-dev"
!macroend
