# 把刚打包好的安装包静默装到本机：覆盖已安装的驿站（装在哪就装回哪），装完重新打开
# 用法：powershell -File scripts/install-local.ps1 -Setup dist\Yizhan-Setup-1.2.3.exe -Version 1.2.3
# 本机没装过就跳过；按“所有用户”装的会弹一次管理员确认
param([Parameter(Mandatory)][string]$Setup, [Parameter(Mandatory)][string]$Version)
$ErrorActionPreference = 'Stop'

$keys = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall',
        'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall',
        'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall'
$find = { Get-ChildItem $keys -ErrorAction SilentlyContinue | ForEach-Object { Get-ItemProperty $_.PSPath } |
          Where-Object { $_.DisplayName -match '(Huiyou Mail|驿站 Yizhan)$' -and $_.UninstallString } | Select-Object -First 1 }

$app = & $find
if (-not $app) { Write-Host '本机没有安装驿站，跳过本地更新。'; exit 0 }
if ($app.UninstallString -notmatch '^"?(.+?)\\Uninstall (?:Huiyou Mail|驿站 Yizhan)\.exe"?') { throw "看不懂卸载路径：$($app.UninstallString)" }
$dir = $Matches[1]
$allUsers = $app.UninstallString -match '/allusers'
Write-Host "本地 $($app.DisplayVersion) → $Version（$dir）"

# 先关掉正在运行的驿站，否则文件被占用装不上（关窗口只是收进托盘，所以还要结束进程）
$running = Get-Process -Name 'Huiyou Mail','驿站 Yizhan' -ErrorAction SilentlyContinue | Where-Object { $_.Path -and (Split-Path -Parent $_.Path) -eq $dir }
if ($running) {
  $running | ForEach-Object { $null = $_.CloseMainWindow() }
  Start-Sleep -Seconds 3
  Get-Process -Name 'Huiyou Mail','驿站 Yizhan' -ErrorAction SilentlyContinue | Where-Object { $_.Path -and (Split-Path -Parent $_.Path) -eq $dir } | Stop-Process -Force
  Start-Sleep -Seconds 1
}

# /D= 必须放最后、路径不加引号（NSIS 的规矩）
$argv = @('/S')
if ($allUsers) { $argv += '/allusers' }
$argv += "/D=$dir"
$p = if ($allUsers) { Start-Process (Resolve-Path $Setup) -WindowStyle Hidden -ArgumentList $argv -Verb RunAs -Wait -PassThru }
     else { Start-Process (Resolve-Path $Setup) -WindowStyle Hidden -ArgumentList $argv -Wait -PassThru }
if ($p.ExitCode -ne 0) { throw "安装程序退出码 $($p.ExitCode)" }

$now = (& $find).DisplayVersion
if ($now -ne $Version) { throw "装完后本地版本是 $now，不是 $Version" }
Start-Process (Join-Path $dir '驿站 Yizhan.exe')
Write-Host "本地已更新到 $Version 并重新打开。"
