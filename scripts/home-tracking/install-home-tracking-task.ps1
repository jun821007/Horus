# 安裝／更新 Windows 工作排程 HorusHomeTracking（目前使用者，登入時啟動 + 每 60 分鐘重複）
$ErrorActionPreference = 'Stop'

$taskName = 'HorusHomeTracking'
$vbs = Join-Path $PSScriptRoot 'run-home-tracking.vbs'
if (-not (Test-Path $vbs)) { throw "找不到 $vbs" }

# 用實際登入身分（本機 USERDOMAIN 可能是 WORKGROUP，直接拼會對不到 SID）
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name

$action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument "//B `"$vbs`""

# 登入時一次，加上每 60 分鐘重複（無限期）
$logon = New-ScheduledTaskTrigger -AtLogOn -User $user
$repeat = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 60)
$trigger = @($logon, $repeat)

$settings = New-ScheduledTaskSettingsSet `
    -StartWhenAvailable `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 15) `
    -MultipleInstances IgnoreNew

$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null

$task = Get-ScheduledTask -TaskName $taskName
$info = Get-ScheduledTaskInfo -TaskName $taskName
Write-Host "工作 $taskName 已建立，狀態：$($task.State)"
Write-Host "下次執行時間：$($info.NextRunTime)"
