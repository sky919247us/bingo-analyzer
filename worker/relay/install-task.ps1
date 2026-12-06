# 在 mini-pc 以系統管理員身分執行一次：註冊「開機即啟動」的 BingoRelay 排程（SYSTEM 身分，不必登入桌面）
# 不設執行時間上限（schtasks 預設 72 小時會被強制停止），失敗時每分鐘重試
$action = New-ScheduledTaskAction -Execute 'C:\bingo-relay\run-relay.cmd' -WorkingDirectory 'C:\bingo-relay'
$trigger = New-ScheduledTaskTrigger -AtStartup
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew
$principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
Register-ScheduledTask -TaskName 'BingoRelay' -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
Start-ScheduledTask -TaskName 'BingoRelay'
Start-Sleep -Seconds 3
$t = Get-ScheduledTask -TaskName 'BingoRelay'
"BingoRelay state=" + $t.State
