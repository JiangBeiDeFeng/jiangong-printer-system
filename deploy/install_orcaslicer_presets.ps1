<#
.SYNOPSIS
    建工打印机系统 (YH_RKMPX_V3) — Windows OrcaSlicer 专属配置一键导入脚本
.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\deploy\install_orcaslicer_presets.ps1 -PrinterIp 192.168.137.230
#>
param(
    [string]$PrinterIp = "192.168.137.230"
)

$ErrorActionPreference = "Stop"
$repoRoot = Split-Path -Parent $PSScriptRoot
$srcRoot = Join-Path $repoRoot "orcaslicer_presets"
$orcaUserRoot = Join-Path $env:APPDATA "OrcaSlicer\user"

if (-not (Test-Path $orcaUserRoot)) {
    New-Item -ItemType Directory -Force -Path (Join-Path $orcaUserRoot "default") | Out-Null
}

$targets = Get-ChildItem -Directory $orcaUserRoot | Select-Object -ExpandProperty FullName
if (-not $targets) {
    $targets = @((Join-Path $orcaUserRoot "default"))
}

$now = [int][double]::Parse((Get-Date -UFormat %s))
foreach ($t in $targets) {
    foreach ($sub in @("machine", "process", "filament")) {
        $dstDir = Join-Path $t $sub
        New-Item -ItemType Directory -Force -Path $dstDir | Out-Null
        Get-ChildItem (Join-Path $srcRoot $sub) -Filter "*.json" | ForEach-Object {
            $content = Get-Content $_.FullName -Raw -Encoding UTF8
            if ($sub -eq "machine" -and $PrinterIp) {
                $content = $content -replace '"print_host"\s*:\s*"[^"]*"', "`"print_host`": `"$PrinterIp`""
                $content = $content -replace '"print_host_webui"\s*:\s*"[^"]*"', "`"print_host_webui`": `"http://$PrinterIp`""
            }
            $dstFile = Join-Path $dstDir $_.Name
            [System.IO.File]::WriteAllText($dstFile, $content, (New-Object System.Text.UTF8Encoding($false)))
            $infoFile = [System.IO.Path]::ChangeExtension($dstFile, ".info")
            [System.IO.File]::WriteAllText($infoFile, "sync_info = create`nuser_id = `nsetting_id = `nbase_id = `nupdated_time = $now`n", (New-Object System.Text.UTF8Encoding($false)))
            Write-Host "[OK] Imported: $dstFile"
        }
    }
}

Write-Host "`n全部 OrcaSlicer 预设已导入完成（目标 IP: $PrinterIp）。请重启 OrcaSlicer，选用 YH_RKMPX_V3 0.4 nozzle 即可！"
