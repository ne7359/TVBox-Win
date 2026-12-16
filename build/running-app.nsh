; 安装时在数据保护节提前检查，包括 UAC 内层。卸载时沿用模板的调用时机。
; 取代默认的目录前缀匹配，避免关闭安装目录里的其他程序。
!ifdef BUILD_UNINSTALLER
  !define TVBOX_NS "un."
  !define TVBOX_OPERATION "卸载"
!else
  !define TVBOX_NS ""
  !define TVBOX_OPERATION "安装"
!endif

; $R0 为 check/close/force，$R1 为 clear/running/blocked。
; $R4 到 $R6 为新旧程序路径，$R8 为当前会话，$R9 为安装程序自身 PID。
Function ${TVBOX_NS}TvboxScan
  StrCpy $R1 "clear"
  System::Call 'kernel32::CreateToolhelp32Snapshot(i 2, i 0) p.r0'
  ${If} $0 == -1
    StrCpy $R1 "blocked"
    Return
  ${EndIf}
  ; 32 位 NSIS 的 PROCESSENTRY32W 由 9 个 DWORD 和 260 个宽字符组成。
  System::Alloc 556
  Pop $1
  ${If} $1 == 0
    System::Call 'kernel32::CloseHandle(p r0)'
    StrCpy $R1 "blocked"
    Return
  ${EndIf}
  System::Call '*$1(i 556)'
  System::Call 'kernel32::Process32FirstW(p r0, p r1) i.r2'
  ${If} $2 == 0
    StrCpy $R1 "blocked"
  ${EndIf}
  ${While} $2 != 0
    System::Call '*$1(i, i, i.r3, i, i, i, i, i, i, &w260.r4)'
    ${If} $4 == "${APP_EXECUTABLE_FILENAME}"
    ${AndIf} $3 != $R9
      StrCpy $5 0x1000
      ${If} $R0 == "force"
        StrCpy $5 0x1001
      ${EndIf}
      System::Call 'kernel32::OpenProcess(i r5, i 0, i r3) p.r5 ?e'
      Pop $6
      ${If} $5 == 0
        ; ERROR_INVALID_PARAMETER 通常是目标已经退出。
        ${If} $6 != 87
          StrCpy $R1 "blocked"
        ${EndIf}
      ${Else}
        System::Call 'kernel32::QueryFullProcessImageNameW(p r5, i 0, w .r7, *i ${NSIS_MAX_STRLEN}) i.r6'
        ${If} $6 == 0
          StrCpy $R1 "blocked"
        ${ElseIf} $7 == $R4
        ${OrIf} $7 == $R5
        ${OrIf} $7 == $R6
          System::Call 'kernel32::ProcessIdToSessionId(i r3, *i .r8) i.r6'
          ${If} $6 == 0
          ${OrIf} $8 != $R8
            StrCpy $R1 "blocked"
          ${Else}
            ${If} $R1 != "blocked"
              StrCpy $R1 "running"
            ${EndIf}
            ${If} $R0 == "close"
              ; 发送带有安装器标记的 WM_CLOSE。托盘中隐藏的窗口也能收到。
              StrCpy $8 0
              ${Do}
                FindWindow $8 "Chrome_WidgetWin_1" "" "" $8
                ${If} $8 == 0
                  ${Break}
                ${EndIf}
                System::Call 'user32::GetWindowThreadProcessId(p r8, *i .r9) i.r6'
                ${If} $6 != 0
                ${AndIf} $9 == $3
                  System::Call 'user32::PostMessageW(p r8, i 0x0010, p 0x54564258, p 0)'
                ${EndIf}
              ${Loop}
            ${ElseIf} $R0 == "force"
              ; 在已核实完整路径的同一个句柄上操作，避免按 PID 或名称误关其他程序。
              System::Call 'kernel32::TerminateProcess(p r5, i 0) i.r6'
            ${EndIf}
          ${EndIf}
        ${EndIf}
        System::Call 'kernel32::CloseHandle(p r5)'
      ${EndIf}
    ${EndIf}
    System::Call 'kernel32::Process32NextW(p r0, p r1) i.r2'
  ${EndWhile}
  System::Free $1
  System::Call 'kernel32::CloseHandle(p r0)'
FunctionEnd

!macro TVBOX_EXE_PATH DIR OUT
  StrCpy ${OUT} ""
  ${If} "${DIR}" != ""
  ${AndIf} ${FileExists} "${DIR}\${APP_EXECUTABLE_FILENAME}"
    GetFullPathName ${OUT} "${DIR}\${APP_EXECUTABLE_FILENAME}"
    ${If} ${OUT} == ""
      !insertmacro TVBOX_ABORT "无法确认程序路径，请检查目录权限后重试。"
    ${EndIf}
  ${EndIf}
!macroend

; 等待主进程、后端和渲染进程全部退出。每次只观察，不重复发送关闭消息。
!macro TVBOX_WAIT_EXIT TICKS
  StrCpy $R0 "check"
  StrCpy $R2 ${TICKS}
  ${While} $R2 > 0
    Sleep 250
    Call ${TVBOX_NS}TvboxScan
    ${If} $R1 == "clear"
      Goto tvbox_closed
    ${EndIf}
    IntOp $R2 $R2 - 1
  ${EndWhile}
!macroend

Function ${TVBOX_NS}TvboxEnsureClosed
  System::Store "S"
  !insertmacro TVBOX_EXE_PATH "$INSTDIR" $R4
  StrCpy $R5 ""
  StrCpy $R6 ""
  !ifndef BUILD_UNINSTALLER
    !insertmacro TVBOX_EXE_PATH "$TvboxOld" $R5
    !insertmacro TVBOX_EXE_PATH "$TvboxOther" $R6
  !endif
  ${If} $R4 == ""
  ${AndIf} $R5 == ""
  ${AndIf} $R6 == ""
    Goto tvbox_closed
  ${EndIf}
  System::Call 'kernel32::GetCurrentProcessId() i.R9'
  System::Call 'kernel32::ProcessIdToSessionId(i R9, *i .R8) i.r0'
  ${If} $0 == 0
    Goto tvbox_cancel
  ${EndIf}

  tvbox_retry:
    StrCpy $R0 "check"
    Call ${TVBOX_NS}TvboxScan
    ${If} $R1 == "clear"
      Goto tvbox_closed
    ${EndIf}
    ; 静默更新只等进程收尾，不替用户同意关闭或强制结束。
    ${If} ${Silent}
      !insertmacro TVBOX_WAIT_EXIT 40
      SetErrorLevel 1618
      Quit
    ${EndIf}
    ${If} $R1 == "blocked"
      Goto tvbox_blocked
    ${EndIf}
    MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2|MB_SETFOREGROUND "TVBox Win 正在运行。是否关闭并继续${TVBOX_OPERATION}？$\r$\n$\r$\n选择“是”会停止播放和下载。选择“否”将取消${TVBOX_OPERATION}并保持程序运行。" /SD IDNO IDNO tvbox_cancel
    DetailPrint "正在等待 TVBox Win 退出…"
    StrCpy $R0 "close"
    Call ${TVBOX_NS}TvboxScan
    !insertmacro TVBOX_WAIT_EXIT 20
    ${If} $R1 == "running"
      MessageBox MB_YESNO|MB_ICONEXCLAMATION|MB_DEFBUTTON2 "TVBox Win 仍在运行，可能已缩到系统托盘。是否强制关闭并继续${TVBOX_OPERATION}？$\r$\n$\r$\n强制关闭可能会丢失未保存的进度。选择“否”将取消${TVBOX_OPERATION}。" /SD IDNO IDNO tvbox_cancel
      StrCpy $R0 "force"
      Call ${TVBOX_NS}TvboxScan
      !insertmacro TVBOX_WAIT_EXIT 12
    ${EndIf}
  tvbox_blocked:
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "无法确认 TVBox Win 已完全退出。请检查其他用户会话或管理员权限，退出程序后重试。" /SD IDCANCEL IDRETRY tvbox_retry
  tvbox_cancel:
    SetErrorLevel 1602
    Quit
  tvbox_closed:
    System::Store "L"
    ClearErrors
FunctionEnd
