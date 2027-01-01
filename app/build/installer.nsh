; Keepsake 安装器 / 卸载器自定义脚本（2027-01-02「升级弹 Failed to uninstall old application files. : 2」修复）
;
; 实测结论（本机 Windows，electron-builder 26.18.0 自带 NSIS）：
;   1) NSIS 的 Rename 跨卷可行（探针 D:\ → C:\ 返回成功）；无修复对照组装在 D 盘静默重装
;      （模拟升级）exit 0 成功 →「装在非系统盘、跨卷 Rename 必失败」的说法不成立，不再按卷判断。
;   2) 安装目录内有文件被独占打开（模拟旧进程/子进程未退净）时，对照组安装器复现出与用户
;      截图一致的失败：安装器退出码 2。链路 = 旧版卸载器 un.atomicRMDir 搬不动被占用的文件
;      → un.restoreFiles → Abort（卸载器退出码 2）→ 安装器 handleUninstallResult 报错退出。
;   → 目标：让「旧版文件被占用」不再一碰就死，并给中文处置指引。
;
; 两个钩子宏（沿用 electron-builder 模板钩子名）：
;   customUnInstallCheck（安装器侧，本安装包起即生效，不依赖旧版卸载器是哪一版）：
;     旧版卸载器返回非 0 时先静默自动补救最多 2 轮——taskkill 杀掉 Keepsake 进程树（含脱离
;     父进程的子进程）→ 等 2 秒让系统释放句柄 → 重新调用 uninstallOldVersion；仍失败才弹
;     中文对话框（「重试」再走一轮 / 「取消」退出码 2）。静默模式（/S，软件内更新）不弹框，
;     按取消处理（/SD IDCANCEL）。
;   customRemoveFiles（卸载器侧，下一版本起生效——升级时跑的是已安装版本写入磁盘的卸载器）：
;     搬运前先 taskkill 自身进程树；atomicRMDir 失败后再杀一轮 + 等 2 秒重试一次，仍失败才
;     restoreFiles + Abort（原子搬运失败时的恢复保持原逻辑）。

; 只在安装器那趟编译声明（卸载器那趟用不到会触发 NSIS warning-as-error）
!ifndef BUILD_UNINSTALLER
Var g_ksRetryCount
!endif

!macro customRemoveFiles
  ; 先清掉可能占用安装目录的 Keepsake 进程树（含脱离父进程的 helper 子进程）
  nsExec::Exec '"$SYSDIR\taskkill.exe" /F /T /IM ${APP_EXECUTABLE_FILENAME}'
  Pop $0
  Sleep 500

  ${If} ${isUpdated}
    CreateDirectory "$PLUGINSDIR\old-install"

    Push ""
    Call un.atomicRMDir
    Pop $R0

    ${If} $R0 != 0
      ; 仍被占用（杀软扫描 / 刚退出的进程释放句柄需片刻）：再清一轮 + 等 2 秒重试一次
      DetailPrint "File is busy ($R0), retrying after kill + 2s"
      nsExec::Exec '"$SYSDIR\taskkill.exe" /F /T /IM ${APP_EXECUTABLE_FILENAME}'
      Pop $0
      Sleep 2000
      Push ""
      Call un.atomicRMDir
      Pop $R0
    ${EndIf}

    ${If} $R0 != 0
      DetailPrint "File is busy, aborting: $R0"

      ; Attempt to restore previous directory
      Push ""
      Call un.restoreFiles
      Pop $R0

      Abort `Can't rename "$INSTDIR" to "$PLUGINSDIR\old-install".`
    ${EndIf}
  ${EndIf}

  ; Move out of $INSTDIR so it can be removed
  SetOutPath $TEMP
  RMDir /r $INSTDIR
!macroend

!macro customUnInstallCheck
  ; 复现 electron-builder 默认的「启动卸载器失败」判定（本宏替换了默认实现，必须自己保留）
  IfErrors 0 +3
  DetailPrint `Uninstall was not successful. Not able to launch uninstaller!`
  Return

  ${If} $R0 != 0
    StrCpy $g_ksRetryCount 0

    ks_uninstall_retry:
      IntOp $g_ksRetryCount $g_ksRetryCount + 1
      DetailPrint "Uninstall failed ($R0), retry #$g_ksRetryCount: kill app tree + wait + retry"
      nsExec::Exec '"$SYSDIR\taskkill.exe" /F /T /IM ${APP_EXECUTABLE_FILENAME}'
      Pop $0
      Sleep 2000
      Push "SHELL_CONTEXT"
      Call uninstallOldVersion

      ${If} $R0 != 0
      ${AndIf} $g_ksRetryCount < 2
        Sleep 1000
        Goto ks_uninstall_retry
      ${EndIf}

      ${If} $R0 != 0
        MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION|MB_SETFOREGROUND "无法自动卸载旧版 Keepsake（错误码 $R0），本次升级已中止。$\r$\n$\r$\n常见原因（按可能性从高到低）：$\r$\n  1. 旧版 Keepsake 或其子进程还没退干净，安装目录里的文件仍被占用；$\r$\n  2. 杀毒软件正在扫描安装目录里的文件；$\r$\n  3. 旧版卸载器自身执行失败。$\r$\n$\r$\n处理建议：先完全退出 Keepsake（托盘图标右键 → 退出），等几秒后点「重试」；仍不行就点「取消」，再到 Windows「设置 → 应用 → 已安装的应用」里卸载 Keepsake，然后重新运行本安装包。$\r$\n$\r$\n你的数据不受影响：设置、订阅、媒体库会保留；模型若放在安装目录之外也不会被删。" /SD IDCANCEL IDRETRY ks_uninstall_retry
        DetailPrint `Uninstall was not successful. Uninstaller error code: $R0.`
        SetErrorLevel 2
        Quit
      ${EndIf}
  ${EndIf}
!macroend
