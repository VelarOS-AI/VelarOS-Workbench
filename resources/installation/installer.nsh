!include MUI2.nsh
!include LogicLib.nsh
!include nsDialogs.nsh
!include FileFunc.nsh

Var WorkbenchStatus
Var WorkbenchOutput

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
  nsExec::ExecToStack '"$INSTDIR\resources\app.asar.unpacked\node_modules\node-win-x64\bin\node.exe" "$INSTDIR\resources\manage-data.cjs" configure "$INSTDIR"'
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
  ${AndIf} $WorkbenchDeleteData == 1
    nsExec::ExecToStack '"$INSTDIR\resources\app.asar.unpacked\node_modules\node-win-x64\bin\node.exe" "$INSTDIR\resources\manage-data.cjs" remove "$INSTDIR"'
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
LangString WorkbenchDataInvalid ${LANG_ENGLISH} "Choose a writable installation folder that can contain VelarOS Workbench data."
LangString WorkbenchDataInvalid ${LANG_SIMPCHINESE} "请选择可写、可存放 VelarOS Workbench 数据的安装目录。"
!else
LangString WorkbenchRemoveTitle ${LANG_ENGLISH} "Uninstall options"
LangString WorkbenchRemoveTitle ${LANG_SIMPCHINESE} "卸载与数据"
LangString WorkbenchRemoveNote ${LANG_ENGLISH} "Your data is kept by default. Reinstall in the same folder to use it again."
LangString WorkbenchRemoveNote ${LANG_SIMPCHINESE} "默认保留数据，重新安装到同一目录即可继续使用。"
LangString WorkbenchRemoveData ${LANG_ENGLISH} "Also delete the chats, local history and settings in this installation"
LangString WorkbenchRemoveData ${LANG_SIMPCHINESE} "同时删除此安装目录中的聊天记录、本地历史和设置"
LangString WorkbenchRemoveFailed ${LANG_ENGLISH} "Some data could not be removed. The program will still be uninstalled."
LangString WorkbenchRemoveFailed ${LANG_SIMPCHINESE} "部分数据未能删除，软件仍会继续卸载。"
LangString WorkbenchProgramRemoveFailed ${LANG_ENGLISH} "Could not remove VelarOS Workbench program files."
LangString WorkbenchProgramRemoveFailed ${LANG_SIMPCHINESE} "无法移除 VelarOS Workbench 程序文件。"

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
