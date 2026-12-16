; TVBox Win — 升级、卸载时在安装目录之外保留用户数据。
; 仅在用户确认安装后执行。所有用户安装用 HKLM，当前用户安装用 HKCU。
!define TVBOX_STATE "Software\TVBox Win\DataRecovery"
Var TvboxParent
Var TvboxBackup
Var TvboxIndex
Var TvboxPending

!macro TVBOX_ABORT MESSAGE
  MessageBox MB_ICONSTOP|MB_OK "${MESSAGE}" /SD IDOK
  SetErrorLevel 2
  Abort
!macroend

!macro TVBOX_BACKUP_DATA DIR
  ${If} ${FileExists} "${DIR}\data\*.*"
    ; NSIS 3.04 对不存在的目标调用 GetFullPathName 会返回空串。
    ; 只解析已存在的父目录，再拼接尚未创建的备份名。
    ClearErrors
    GetFullPathName $TvboxParent "${DIR}\.."
    ${If} ${Errors}
    ${OrIf} $TvboxParent == ""
      !insertmacro TVBOX_ABORT "无法确定数据备份的父目录，已停止安装。原目录：${DIR}\data"
    ${EndIf}
    StrCpy $TvboxIndex 0
    StrCpy $TvboxBackup "$TvboxParent\TVBoxWin-Data"
    ${DoWhile} ${FileExists} "$TvboxBackup"
      IntOp $TvboxIndex $TvboxIndex + 1
      StrCpy $TvboxBackup "$TvboxParent\TVBoxWin-Data-$TvboxIndex"
    ${Loop}
    ClearErrors
    Rename "${DIR}\data" "$TvboxBackup"
    ${If} ${Errors}
    ${OrIfNot} ${FileExists} "$TvboxBackup\*.*"
      !insertmacro TVBOX_ABORT "无法将 ${DIR}\data 备份到 $TvboxBackup。请关闭占用该目录的程序并检查写入权限。"
    ${EndIf}
    ClearErrors
    WriteRegStr SHELL_CONTEXT "${TVBOX_STATE}" "Pending" "$TvboxBackup"
    ReadRegStr $TvboxPending SHELL_CONTEXT "${TVBOX_STATE}" "Pending"
    ${If} ${Errors}
    ${OrIf} $TvboxPending != $TvboxBackup
      ClearErrors
      Rename "$TvboxBackup" "${DIR}\data"
      ${If} ${Errors}
        !insertmacro TVBOX_ABORT "无法登记备份路径，数据已保存在 $TvboxBackup。"
      ${EndIf}
      !insertmacro TVBOX_ABORT "无法登记备份路径，数据已还原到 ${DIR}\data。"
    ${EndIf}
    ClearErrors
  ${EndIf}
!macroend

; electron-builder 26 的 installSection.nsh 在 UAC 内层进程跳过
; CHECK_APP_RUNNING。独立的安装节保证这一路径也会在旧卸载器之前保护数据。
; v1.6.1/1.6.2 的卸载器自身有路径错误，必须让它看到旧目录下已无 data。
!macro customCheckAppRunning
  !ifdef BUILD_UNINSTALLER
    Call un.TvboxEnsureClosed
  !endif
!macroend

!macro customHeader
  !ifndef BUILD_UNINSTALLER
    Var TvboxOld
    Var TvboxOther
  !endif
  !include "${BUILD_RESOURCES_DIR}\running-app.nsh"
  !ifndef BUILD_UNINSTALLER
    Section "-TVBoxDataProtection"
      ; 静默的整机升级在后面的主安装节里提权，非管理员外层不得移动目录。
      ${If} $installMode != "all"
      ${OrIf} ${UAC_IsAdmin}
        ReadRegStr $TvboxOld SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" "InstallLocation"
        StrCpy $TvboxOther ""
        ${If} $installMode == "all"
          ReadRegStr $TvboxOther HKCU "${INSTALL_REGISTRY_KEY}" "InstallLocation"
          ; 整机安装还会卸载 HKCU 中登记的版本。不能把两份数据混在一起。
          ${If} $TvboxOther != ""
          ${AndIf} ${FileExists} "$TvboxOther\data\*.*"
            ${If} $TvboxOld != ""
            ${AndIf} $TvboxOther != $TvboxOld
            ${AndIf} ${FileExists} "$TvboxOld\data\*.*"
              !insertmacro TVBOX_ABORT "同时发现两个版本的数据目录，请分别备份后再升级。$\r$\n$TvboxOld\data$\r$\n$TvboxOther\data"
            ${EndIf}
            ; 优先备份有数据的目录，同时保留另一份安装的检测路径。
            Push "$TvboxOld"
            StrCpy $TvboxOld "$TvboxOther"
            Pop $TvboxOther
          ${EndIf}
        ${EndIf}
        ${If} $TvboxOld != ""
        ${AndIf} ${FileExists} "$TvboxOld\${UNINSTALL_FILENAME}"
        ${AndIf} ${FileExists} "$TvboxOld\data\*.*"
        ${AndIf} $TvboxOld != $INSTDIR
        ${AndIf} ${FileExists} "$INSTDIR\data\*.*"
          !insertmacro TVBOX_ABORT "新旧安装位置都有数据。请先选择原安装目录 $TvboxOld 进行升级。"
        ${EndIf}
        ; 先排除目录冲突，用户同意并完成退出后才开始备份和旧版卸载。
        Call TvboxEnsureClosed
        ${If} $TvboxOld != ""
        ${AndIf} ${FileExists} "$TvboxOld\${UNINSTALL_FILENAME}"
          !insertmacro TVBOX_BACKUP_DATA "$TvboxOld"
        ${EndIf}
      ${EndIf}
      ClearErrors
    SectionEnd

    ; 旧卸载失败时尽量恢复原位置。若旧程序已被移除，保留备份由下次安装恢复。
    Function .onInstFailed
      ${If} $TvboxOld != ""
      ${AndIf} $TvboxBackup != ""
      ${AndIf} ${FileExists} "$TvboxOld\${APP_EXECUTABLE_FILENAME}"
      ${AndIf} ${FileExists} "$TvboxBackup\*.*"
      ${AndIfNot} ${FileExists} "$TvboxOld\data"
        ClearErrors
        Rename "$TvboxBackup" "$TvboxOld\data"
        ${IfNot} ${Errors}
          DeleteRegValue SHELL_CONTEXT "${TVBOX_STATE}" "Pending"
        ${EndIf}
      ${EndIf}
    FunctionEnd
  !endif
!macroend

!macro customUnInstall
  !insertmacro TVBOX_BACKUP_DATA "$INSTDIR"
!macroend

!macro customInstall
  ; 优先使用本次升级创建的路径。重试或重装时再读取已记录的备份。
  ${If} $TvboxBackup == ""
    ReadRegStr $TvboxBackup SHELL_CONTEXT "${TVBOX_STATE}" "Pending"
    ${If} $TvboxBackup == ""
    ${OrIfNot} ${FileExists} "$TvboxBackup\*.*"
      ReadRegStr $TvboxOther SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" "TvboxOldDataDir"
      StrCpy $TvboxBackup "$INSTDIR\..\TVBoxWin-Data"
      ${If} $TvboxOther != ""
      ${AndIf} ${FileExists} "$TvboxOther\..\TVBoxWin-Data\*.*"
        StrCpy $TvboxBackup "$TvboxOther\..\TVBoxWin-Data"
      ${EndIf}
    ${EndIf}
  ${EndIf}
  ${If} $TvboxBackup != ""
  ${AndIf} ${FileExists} "$TvboxBackup\*.*"
  ${AndIfNot} ${FileExists} "$INSTDIR\data"
    ClearErrors
    Rename "$TvboxBackup" "$INSTDIR\data"
    ${If} ${Errors}
      ${IfNot} ${FileExists} "$INSTDIR\data.restoring"
        nsExec::Exec '"$SYSDIR\robocopy.exe" "$TvboxBackup" "$INSTDIR\data.restoring" /E /XJ /R:1 /W:1 /NFL /NDL'
        Pop $R8
        ${If} $R8 == 1
        ${OrIf} $R8 == 0
          Rename "$INSTDIR\data.restoring" "$INSTDIR\data"
        ${EndIf}
      ${EndIf}
    ${EndIf}
    ${If} ${FileExists} "$INSTDIR\data\*.*"
      DeleteRegValue SHELL_CONTEXT "${TVBOX_STATE}" "Pending"
      DeleteRegValue SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" "TvboxOldDataDir"
    ${Else}
      !insertmacro TVBOX_ABORT "未能恢复数据。备份保留在 $TvboxBackup，请检查目录权限和剩余空间。"
    ${EndIf}
  ${EndIf}
  ClearErrors
!macroend
