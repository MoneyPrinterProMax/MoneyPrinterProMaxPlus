; Clean up isolated Muse browser profiles and companion cache on real uninstall.
; Skipped when $UpdateMode = 1 so in-place app updates keep existing logged-in profiles.
!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $UpdateMode <> 1
    SetShellVarContext current
    ${If} ${FileExists} "$LOCALAPPDATA\MPPMP\muse-profiles\*.*"
      nsExec::ExecToLog `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -WindowStyle Hidden -Command "$$target = Join-Path $$env:LOCALAPPDATA 'MPPMP\muse-profiles'; Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { ($$_.Name -eq 'msedge.exe' -or $$_.Name -eq 'chrome.exe') -and $$_.CommandLine -and $$_.CommandLine.IndexOf($$target, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 } | ForEach-Object { & taskkill /F /T /PID $$_.ProcessId 2>$$null | Out-Null }"`
      Pop $0
      Sleep 400
    ${EndIf}
    RMDir /r "$LOCALAPPDATA\MPPMP\muse-profiles"
    RMDir /r "$LOCALAPPDATA\MPPMP\companion-media"
    Delete "$LOCALAPPDATA\MPPMP\muse-worker.json"
    RMDir "$LOCALAPPDATA\MPPMP"
  ${EndIf}
!macroend
