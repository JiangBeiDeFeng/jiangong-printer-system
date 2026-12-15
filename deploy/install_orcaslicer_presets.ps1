# 建工 3D 打印机 (YH_RKMPX_V3) — 学生端 OrcaSlicer 预设一键导入脚本
$ErrorActionPreference = "Stop"
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$presetSrc = Join-Path $scriptDir "presets"
if (-not (Test-Path $presetSrc)) { $presetSrc = Join-Path (Split-Path -Parent $scriptDir) "orcaslicer_presets" }
$orcaRoot  = Join-Path $env:APPDATA "OrcaSlicer"
$userRoot  = Join-Path $orcaRoot "user"

# 1. 检查 OrcaSlicer 是否正在运行
$running = Get-Process -Name "orca-slicer" -ErrorAction SilentlyContinue
if ($running) {
    Write-Host "[提示] 检测到 OrcaSlicer 正在运行！" -ForegroundColor Yellow
    Write-Host "       请先完全关闭 OrcaSlicer 软件，然后按任意键继续导入..." -ForegroundColor Yellow
    $null = $Host.UI.RawUI.ReadKey("NoEcho,IncludeKeyDown")
    $running = Get-Process -Name "orca-slicer" -ErrorAction SilentlyContinue
    if ($running) {
        Write-Host "[警告] OrcaSlicer 仍在运行，请手动关闭后再重新双击本工具。" -ForegroundColor Red
        exit 1
    }
}

# 2. 可选：修改三台打印机 IP（适配不同教室/机房路由器）
$ip1 = "192.168.137.230"
$ip2 = "192.168.137.244"
$ip3 = "192.168.137.229"

Write-Host "当前默认打印机 IP：" -ForegroundColor Cyan
Write-Host "  1 号机 (YH_RKMPX_V3 0.4 nozzle)      : $ip1"
Write-Host "  2 号机 (YH_RKMPX_V3 (#2) 0.4 nozzle) : $ip2"
Write-Host "  3 号机 (YH_RKMPX_V3 (#3) 0.4 nozzle) : $ip3"
Write-Host ""
$ans = Read-Host "是否需要修改上述 IP？（直接按回车保持默认；输入 y 修改）"
if ($ans -match "^[yY]$") {
    $v = Read-Host "请输入 1 号机 IP（回车保持 $ip1）"; if ($v.Trim()) { $ip1 = $v.Trim() }
    $v = Read-Host "请输入 2 号机 IP（回车保持 $ip2）"; if ($v.Trim()) { $ip2 = $v.Trim() }
    $v = Read-Host "请输入 3 号机 IP（回车保持 $ip3）"; if ($v.Trim()) { $ip3 = $v.Trim() }
}

# 3. 确定要写入的所有 OrcaSlicer 用户配置目录（兼容 default 和登录后生成的 UUID 目录）
$targets = @()
$defaultDir = Join-Path $userRoot "default"
New-Item -ItemType Directory -Force -Path $defaultDir | Out-Null
$targets += $defaultDir

if (Test-Path $userRoot) {
    Get-ChildItem -Path $userRoot -Directory | ForEach-Object {
        if ($_.FullName -ne $defaultDir) {
            $targets += $_.FullName
        }
    }
}

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$ipMap = @{
    "YH_RKMPX_V3 0.4 nozzle.json"      = $ip1
    "YH_RKMPX_V3 (#2) 0.4 nozzle.json" = $ip2
    "YH_RKMPX_V3 (#3) 0.4 nozzle.json" = $ip3
}

# 4. 复制并写入机台、耗材、工艺预设
foreach ($t in $targets) {
    foreach ($sub in @("machine", "filament", "process")) {
        $dstSub = Join-Path $t $sub
        New-Item -ItemType Directory -Force -Path $dstSub | Out-Null
        Get-ChildItem -Path (Join-Path $presetSrc $sub) -Filter "*.json" | ForEach-Object {
            $content = [System.IO.File]::ReadAllText($_.FullName, [System.Text.Encoding]::UTF8)
            if ($sub -eq "machine" -and $ipMap.ContainsKey($_.Name)) {
                $newIp = $ipMap[$_.Name]
                $content = $content -replace '"print_host":\s*"[^"]*"', "`"print_host`": `"$newIp`""
                $content = $content -replace '"print_host_webui":\s*"[^"]*"', "`"print_host_webui`": `"http://${newIp}:8899`""
            }
            [System.IO.File]::WriteAllText((Join-Path $dstSub $_.Name), $content, $utf8NoBom)
        }
    }
    Write-Host "[OK] 已导入预设到: $t" -ForegroundColor Green
}

# 5. 确保 OrcaSlicer.conf 中已启用基础机型 Custom / Generic Klipper Printer（否则首次安装的新电脑可能不显示）
$confPath = Join-Path $orcaRoot "OrcaSlicer.conf"
if (Test-Path $confPath) {
    try {
        $raw = [System.IO.File]::ReadAllText($confPath, [System.Text.Encoding]::UTF8)
        if ($raw -notmatch '"Generic Klipper Printer"') {
            # 若存在 "models": [ 则插入 Custom / Generic Klipper Printer
            $klipperEntry = '{ "model": "Generic Klipper Printer", "nozzle_diameter": "0.4", "vendor": "Custom" }'
            if ($raw -match '"models"\s*:\s*\[') {
                $patched = [regex]::Replace($raw, '"models"\s*:\s*\[', "`"models`": [`n        $klipperEntry,", 1)
                Copy-Item $confPath "$confPath.bak" -Force
                [System.IO.File]::WriteAllText($confPath, $patched, $utf8NoBom)
                Write-Host "[OK] 已自动启用基础 Klipper 机型（原配置已备份为 OrcaSlicer.conf.bak）" -ForegroundColor Green
            }
        } else {
            Write-Host "[OK] 检测到基础 Klipper 机型已启用" -ForegroundColor Green
        }
    } catch {
        Write-Host "[提示] 未能自动修改 OrcaSlicer.conf，如打开后看不到预设，请在「选择打印机」里勾选 Custom -> Generic Klipper Printer (0.4)" -ForegroundColor Yellow
    }
} else {
    Write-Host "[提示] 检测到本机尚未首次运行过 OrcaSlicer。" -ForegroundColor Yellow
    Write-Host "       首次打开 OrcaSlicer 弹出向导时，请务必勾选：Custom -> Generic Klipper Printer (0.4 nozzle)，" -ForegroundColor Yellow
    Write-Host "       完成后再重新双击一次本脚本，预设就会自动出现！" -ForegroundColor Yellow
}

Write-Host ""
Write-Host "============================================================" -ForegroundColor Cyan
Write-Host "  导入完成！打开 OrcaSlicer 后请在左侧选择以下三项：" -ForegroundColor Green
Write-Host "    1) 打印机 : YH_RKMPX_V3 0.4 nozzle（1号机） / (#2) / (#3)"
Write-Host "    2) 耗材丝 : YH_RKMPX_V3 PLA (60C防翘)"
Write-Host "    3) 工  艺 : 0.20mm YH_RKMPX_V3 稳妥防翘"
Write-Host "============================================================" -ForegroundColor Cyan
