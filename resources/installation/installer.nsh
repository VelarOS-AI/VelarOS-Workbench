!include MUI2.nsh
!include LogicLib.nsh
!include nsDialogs.nsh
!include FileFunc.nsh

Var WorkbenchStatus
Var WorkbenchOutput

!define WorkbenchOpenWithKey "Software\Classes\Applications\${PRODUCT_FILENAME}.exe"
!define WorkbenchOpenWithCommand '"$INSTDIR\${PRODUCT_FILENAME}.exe" "%1"'
!define WorkbenchOpenFolderKey "Software\Classes\Directory\shell\VelarOSWorkbench"
!define WorkbenchOpenFolderBackgroundKey "Software\Classes\Directory\Background\shell\VelarOSWorkbench"
!define WorkbenchOpenFolderCommand '"$INSTDIR\${PRODUCT_FILENAME}.exe" "%1"'
!define WorkbenchOpenFolderBackgroundCommand '"$INSTDIR\${PRODUCT_FILENAME}.exe" "%V"'

!macro WorkbenchOpenWithType EXTENSION
  WriteRegStr HKCU "${WorkbenchOpenWithKey}\SupportedTypes" ".${EXTENSION}" ""
!macroend

!ifndef BUILD_UNINSTALLER
; 数据随安装目录保存，安装到当前用户可写的位置。
!macro customInit
  StrCpy $hasPerMachineInstallation 0
  ${If} $installMode != "CurrentUser"
    !insertmacro setInstallModePerUser
  ${EndIf}
!macroend

!macro customInstallMode
  StrCpy $isForceCurrentInstall 1
!macroend

!macro customInstall
  nsExec::ExecToStack '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\resources\windows-maintenance.ps1" configure "$INSTDIR"'
  Pop $WorkbenchStatus
  Pop $WorkbenchOutput
  ${If} $WorkbenchStatus != 0
    DetailPrint "$WorkbenchOutput"
    ${IfNot} ${Silent}
      MessageBox MB_OK|MB_ICONSTOP "$(WorkbenchDataInvalid)$\r$\n$WorkbenchOutput"
    ${EndIf}
    SetErrorLevel 1
    Abort
  ${EndIf}
  ; 注册为可选的「打开方式」，不写扩展名的默认程序。
  WriteRegStr HKCU "${WorkbenchOpenWithKey}" "FriendlyAppName" "${PRODUCT_NAME}"
  WriteRegStr HKCU "${WorkbenchOpenWithKey}\DefaultIcon" "" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}",0'
  WriteRegStr HKCU "${WorkbenchOpenWithKey}\shell\open\command" "" '${WorkbenchOpenWithCommand}'
  !insertmacro WorkbenchOpenWithType txt
  !insertmacro WorkbenchOpenWithType md
  !insertmacro WorkbenchOpenWithType markdown
  !insertmacro WorkbenchOpenWithType json
  !insertmacro WorkbenchOpenWithType jsonc
  !insertmacro WorkbenchOpenWithType yaml
  !insertmacro WorkbenchOpenWithType yml
  !insertmacro WorkbenchOpenWithType toml
  !insertmacro WorkbenchOpenWithType csv
  !insertmacro WorkbenchOpenWithType log
  !insertmacro WorkbenchOpenWithType js
  !insertmacro WorkbenchOpenWithType jsx
  !insertmacro WorkbenchOpenWithType ts
  !insertmacro WorkbenchOpenWithType tsx
  !insertmacro WorkbenchOpenWithType html
  !insertmacro WorkbenchOpenWithType css
  !insertmacro WorkbenchOpenWithType vue
  !insertmacro WorkbenchOpenWithType py
  !insertmacro WorkbenchOpenWithType go
  !insertmacro WorkbenchOpenWithType rs
  !insertmacro WorkbenchOpenWithType java
  !insertmacro WorkbenchOpenWithType c
  !insertmacro WorkbenchOpenWithType cpp
  !insertmacro WorkbenchOpenWithType h
  !insertmacro WorkbenchOpenWithType hpp
  !insertmacro WorkbenchOpenWithType cs
  !insertmacro WorkbenchOpenWithType sh
  !insertmacro WorkbenchOpenWithType ps1
  !insertmacro WorkbenchOpenWithType sql
  !insertmacro WorkbenchOpenWithType vel
  ; 资源管理器的文件夹菜单和文件夹空白处菜单都直接把目录交给单实例入口。
  WriteRegStr HKCU "${WorkbenchOpenFolderKey}" "" "$(WorkbenchOpenFolder)"
  WriteRegStr HKCU "${WorkbenchOpenFolderKey}" "MUIVerb" "$(WorkbenchOpenFolder)"
  WriteRegStr HKCU "${WorkbenchOpenFolderKey}" "Icon" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}",0'
  WriteRegStr HKCU "${WorkbenchOpenFolderKey}\command" "" '${WorkbenchOpenFolderCommand}'
  WriteRegStr HKCU "${WorkbenchOpenFolderBackgroundKey}" "" "$(WorkbenchOpenFolder)"
  WriteRegStr HKCU "${WorkbenchOpenFolderBackgroundKey}" "MUIVerb" "$(WorkbenchOpenFolder)"
  WriteRegStr HKCU "${WorkbenchOpenFolderBackgroundKey}" "Icon" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}",0'
  WriteRegStr HKCU "${WorkbenchOpenFolderBackgroundKey}\command" "" '${WorkbenchOpenFolderBackgroundCommand}'
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend
!else
Var WorkbenchDeleteData
Var WorkbenchCheckbox

!macro customUnInit
  StrCpy $WorkbenchDeleteData 0
  ${IfNot} ${isUpdated}
    ${GetParameters} $0
    ClearErrors
    ${GetOptions} $0 "/DELETE_DATA" $1
    ${IfNot} ${Errors}
      StrCpy $WorkbenchDeleteData 1
    ${EndIf}
  ${EndIf}
  ClearErrors
!macroend

!macro customUnWelcomePage
  UninstPage custom un.WorkbenchDataPage un.WorkbenchDataLeave
!macroend

!macro customUnInstall
  ${IfNot} ${isUpdated}
    ReadRegStr $0 HKCU "${WorkbenchOpenWithKey}\shell\open\command" ""
    ${If} $0 == '${WorkbenchOpenWithCommand}'
      DeleteRegKey HKCU "${WorkbenchOpenWithKey}"
      System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
    ${EndIf}
    ReadRegStr $0 HKCU "${WorkbenchOpenFolderKey}\command" ""
    ${If} $0 == '${WorkbenchOpenFolderCommand}'
      DeleteRegKey HKCU "${WorkbenchOpenFolderKey}"
    ${EndIf}
    ReadRegStr $0 HKCU "${WorkbenchOpenFolderBackgroundKey}\command" ""
    ${If} $0 == '${WorkbenchOpenFolderBackgroundCommand}'
      DeleteRegKey HKCU "${WorkbenchOpenFolderBackgroundKey}"
    ${EndIf}
    System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
  ${EndIf}
  ${IfNot} ${isUpdated}
  ${AndIf} $WorkbenchDeleteData == 1
    nsExec::ExecToStack '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\resources\windows-maintenance.ps1" remove "$INSTDIR"'
    Pop $WorkbenchStatus
    Pop $WorkbenchOutput
    ${If} $WorkbenchStatus != 0
      DetailPrint "$WorkbenchOutput"
      ${IfNot} ${Silent}
        MessageBox MB_OK|MB_ICONEXCLAMATION "$(WorkbenchRemoveFailed)"
      ${EndIf}
    ${EndIf}
  ${EndIf}
!macroend

!macro customRemoveFiles
  Call un.WorkbenchRemoveProgram
!macroend
!endif

; electron-builder 在页面与语言初始化后调用，保证 MUI 界面变量和语言常量已定义。
!macro customHeader
!ifndef BUILD_UNINSTALLER
LangString WorkbenchDataInvalid ${LANG_ENGLISH} "Choose a writable installation folder that can contain VelarOS ADE data."
LangString WorkbenchDataInvalid ${LANG_SIMPCHINESE} "请选择可写、可存放 VelarOS ADE 数据的安装目录。"
LangString WorkbenchOpenFolder ${LANG_ENGLISH} "Open with VelarOS ADE"
LangString WorkbenchOpenFolder ${LANG_SIMPCHINESE} "在 VelarOS ADE 中打开"
!else
LangString WorkbenchRemoveTitle ${LANG_ENGLISH} "Uninstall options"
LangString WorkbenchRemoveTitle ${LANG_SIMPCHINESE} "卸载与数据"
LangString WorkbenchRemoveNote ${LANG_ENGLISH} "Your data is kept by default. Reinstall in the same folder to use it again."
LangString WorkbenchRemoveNote ${LANG_SIMPCHINESE} "默认保留数据，重新安装到同一目录即可继续使用。"
LangString WorkbenchRemoveData ${LANG_ENGLISH} "Also delete the chats, local history and settings in this installation"
LangString WorkbenchRemoveData ${LANG_SIMPCHINESE} "同时删除此安装目录中的聊天记录、本地历史和设置"
LangString WorkbenchRemoveFailed ${LANG_ENGLISH} "Some data could not be removed. The program will still be uninstalled."
LangString WorkbenchRemoveFailed ${LANG_SIMPCHINESE} "部分数据未能删除，软件仍会继续卸载。"
LangString WorkbenchProgramRemoveFailed ${LANG_ENGLISH} "Could not remove VelarOS ADE program files."
LangString WorkbenchProgramRemoveFailed ${LANG_SIMPCHINESE} "无法移除 VelarOS ADE 程序文件。"

Function un.WorkbenchDataPage
  !insertmacro MUI_HEADER_TEXT "$(WorkbenchRemoveTitle)" "$(WorkbenchRemoveNote)"
  nsDialogs::Create 1018
  Pop $0
  ${NSD_CreateLabel} 0 0 100% 28u "$(WorkbenchRemoveNote)"
  Pop $0
  ${NSD_CreateCheckbox} 0 35u 100% 28u "$(WorkbenchRemoveData)"
  Pop $WorkbenchCheckbox
  ${NSD_CreateLabel} 0 75u 100% 40u "$INSTDIR\data"
  Pop $0
  nsDialogs::Show
FunctionEnd

Function un.WorkbenchDataLeave
  ${NSD_GetState} $WorkbenchCheckbox $WorkbenchDeleteData
FunctionEnd

Function un.WorkbenchRemoveProgram
  ; 先在同卷移走程序文件，失败时放回已移动的文件。始终跳过 data。
  SetOutPath $TEMP
  ClearErrors
  GetTempFileName $0 "$INSTDIR"
  IfErrors failed
  Delete "$0"
  CreateDirectory "$0"
  IfErrors failed
  ${GetFileName} "$0" $1
  FindFirst $2 $3 "$INSTDIR\*"
  moveNext:
    StrCmp $3 "" moved
    StrCmp $3 "." skip
    StrCmp $3 ".." skip
    StrCmp $3 "data" skip
    StrCmp $3 "$1" skip
    ClearErrors
    Rename "$INSTDIR\$3" "$0\$3"
    IfErrors restore
  skip:
    FindNext $2 $3
    Goto moveNext
  moved:
    FindClose $2
    RMDir /r "$0"
    RMDir "$INSTDIR"
    Return
  restore:
    FindClose $2
    DetailPrint "$INSTDIR\$3"
    FindFirst $2 $3 "$0\*"
  restoreNext:
    StrCmp $3 "" restored
    StrCmp $3 "." restoreSkip
    StrCmp $3 ".." restoreSkip
    Rename "$0\$3" "$INSTDIR\$3"
  restoreSkip:
    FindNext $2 $3
    Goto restoreNext
  restored:
    FindClose $2
    RMDir "$0"
  failed:
    ${IfNot} ${Silent}
      MessageBox MB_OK|MB_ICONSTOP "$(WorkbenchProgramRemoveFailed)"
    ${EndIf}
    SetErrorLevel 1
    Abort
FunctionEnd
!endif
!macroend
