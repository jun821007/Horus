# 家裡主機背景查物流：執行 backend/scripts/home-tracking-worker.ts
$ErrorActionPreference = 'Continue'

$backend = 'C:\Users\rsz97\Horus\backend'
$logDir = Join-Path $env:LOCALAPPDATA 'horus-home-tracking'
$log = Join-Path $logDir 'worker.log'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null

Set-Location $backend

# worker 自己會寫帶時間戳的 log；這裡只把其餘輸出（例如 stderr、崩潰訊息）追加到同一個 log，避免重複
& npx.cmd tsx scripts/home-tracking-worker.ts 2>&1 | ForEach-Object {
    $line = "$_"
    if ($line -and $line -notmatch '^\d{4}-\d{2}-\d{2}T') {
        Add-Content -Path $log -Value $line -Encoding UTF8
    }
}
exit $LASTEXITCODE
