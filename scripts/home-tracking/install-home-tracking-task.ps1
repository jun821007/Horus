# 安裝／更新 Windows 工作排程 HorusHomeTracking（目前使用者）
# 時段：每天 11:00～15:00，每小時一次（11、12、13、14、15 點各一次，共 5 次）；其他時間不查
$ErrorActionPreference = 'Stop'

$taskName = 'HorusHomeTracking'
$vbs = Join-Path $PSScriptRoot 'run-home-tracking.vbs'
if (-not (Test-Path $vbs)) { throw "找不到 $vbs" }

# 用實際登入身分（本機 USERDOMAIN 可能是 WORKGROUP，直接拼會對不到 SID）
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name

$action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument "//B `"$vbs`""

# 每日 11:00 觸發，之後每 1 小時重複，持續 4 小時 30 分（11:00、12:00、13:00、14:00、15:00；16:00 不會跑）
$trigger = New-ScheduledTaskTrigger -Daily -At '11:00'
$repeatTemplate = New-ScheduledTaskTrigger -Once -At '11:00' `
    -RepetitionInterval (New-TimeSpan -Hours 1) `
    -RepetitionDuration (New-TimeSpan -Hours 4 -Minutes 30)
$trigger.Repetition = $repeatTemplate.Repetition

# 不設 StartWhenAvailable：錯過就跳過，避免電腦晚上開機時補跑
$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 15) `
    -MultipleInstances IgnoreNew

$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null

$task = Get-ScheduledTask -TaskName $taskName
$info = Get-ScheduledTaskInfo -TaskName $taskName
Write-Host "工作 $taskName 已建立，狀態：$($task.State)"
Write-Host "排程：每天 11:00～15:00，每小時一次（共 5 次）"
Write-Host "下次執行時間：$($info.NextRunTime)"
