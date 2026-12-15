#!/usr/bin/env bash
# 建工打印机系统 (YH_RKMPX_V3) — 打印机上位机一键自动部署脚本
# 适用环境：RK356x Debian 11 + Klipper v0.13 + Moonraker + KlipperScreen + Chromium
# 用法：在打印机上位机（yhcx 用户）下执行：
#   bash deploy/deploy_on_printer.sh
# 可选参数：
#   --ui-only       仅部署极简工业触摸屏 UI，不覆盖 printer.cfg
#   --config-only   仅部署 Klipper 配置，不更改触摸屏 UI

set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CFG_DST="/home/yhcx/printer_data/config"
UI_DST="/home/yhcx/simple_touch_ui"
KS_HOOK="/home/yhcx/KlipperScreen/scripts/launch_KlipperScreen.sh"
TS="$(date +%Y%m%d_%H%M%S)"

DO_CFG=1
DO_UI=1
for arg in "$@"; do
    case "$arg" in
        --ui-only) DO_CFG=0 ;;
        --config-only) DO_UI=0 ;;
    esac
done

echo "============================================================"
echo " 建工打印机系统 (YH_RKMPX_V3) 自动部署脚本"
echo " Repo: $REPO_DIR"
echo "============================================================"

# 1. 部署 Klipper 配置文件
if [ "$DO_CFG" -eq 1 ]; then
    echo "[1/4] 备份并部署 Klipper 配置到 $CFG_DST ..."
    mkdir -p "$CFG_DST/backups_auto"
    for f in printer.cfg YH_mini_12864_v3.cfg moonraker.conf; do
        if [ -f "$CFG_DST/$f" ]; then
            cp -a "$CFG_DST/$f" "$CFG_DST/backups_auto/${f}.${TS}.bak"
        fi
    done

    cp "$REPO_DIR/klipper_config/printer.cfg" "$CFG_DST/printer.cfg"
    cp "$REPO_DIR/klipper_config/YH_mini_12864_v3.cfg" "$CFG_DST/YH_mini_12864_v3.cfg"
    sed -i 's/\r$//' "$CFG_DST/printer.cfg" "$CFG_DST/YH_mini_12864_v3.cfg"

    # 若原机使用 CANBUS（canbus_uuid），保留原 CANBUS 连接方式；否则自动识别 USB 串口 by-id
    EXISTING_CAN="$(grep -E '^\s*canbus_uuid\s*:' "$CFG_DST/backups_auto/YH_mini_12864_v3.cfg.${TS}.bak" 2>/dev/null | head -n 1 || true)"
    if [ -n "$EXISTING_CAN" ]; then
        echo "    检测到原机使用 CANBUS 主板，自动保留: $EXISTING_CAN"
        sed -i "s|^serial:.*|#serial: auto-disabled-for-canbus\n$EXISTING_CAN|" "$CFG_DST/YH_mini_12864_v3.cfg"
        sed -i "s|^restart_method:.*|#restart_method: command|" "$CFG_DST/YH_mini_12864_v3.cfg"
    else
        DETECTED_SERIAL="$(ls /dev/serial/by-id/usb-Klipper_* 2>/dev/null | head -n 1 || true)"
        if [ -n "$DETECTED_SERIAL" ]; then
            echo "    检测到主板串口: $DETECTED_SERIAL"
            sed -i "s|^serial:.*|serial: $DETECTED_SERIAL|" "$CFG_DST/YH_mini_12864_v3.cfg"
        else
            echo "    [警告] 未检测到 /dev/serial/by-id/usb-Klipper_*，保留配置中的默认串口路径"
        fi
    fi
fi

# 2. 部署 1024x600 极简工业触摸屏 UI
if [ "$DO_UI" -eq 1 ]; then
    echo "[2/4] 部署 1024x600 极简工业触屏 UI 到 $UI_DST ..."
    mkdir -p "$UI_DST/web"
    cp "$REPO_DIR/simple_touch_ui/server.py" "$UI_DST/"
    cp "$REPO_DIR/simple_touch_ui/xclient.sh" "$UI_DST/"
    cp "$REPO_DIR/simple_touch_ui/switch_ui.sh" "$UI_DST/"
    cp "$REPO_DIR/simple_touch_ui/web/"* "$UI_DST/web/"
    cp "$REPO_DIR/simple_touch_ui/launch_KlipperScreen.sh" "$KS_HOOK"

    sed -i 's/\r$//' \
        "$UI_DST/server.py" \
        "$UI_DST/xclient.sh" \
        "$UI_DST/switch_ui.sh" \
        "$KS_HOOK"
    chmod +x \
        "$UI_DST/server.py" \
        "$UI_DST/xclient.sh" \
        "$UI_DST/switch_ui.sh" \
        "$KS_HOOK"
    echo "simple" > "$UI_DST/ui_mode"
fi

# 3. 开启已保存 WiFi 无限自动重连并关闭省电休眠（防断连 + 附近自动连）
echo "[3/4] 配置 NetworkManager WiFi 自动重连与防休眠..."
if command -v nmcli >/dev/null 2>&1; then
    while IFS=: read -r name type; do
        if [ "$type" = "802-11-wireless" ] && [ -n "$name" ]; then
            sudo nmcli connection modify id "$name" connection.autoconnect yes connection.autoconnect-retries 0 802-11-wireless.powersave 2 2>/dev/null || \
            nmcli connection modify id "$name" connection.autoconnect yes connection.autoconnect-retries 0 802-11-wireless.powersave 2 2>/dev/null || true
            echo "    已开启自动重连 & 禁用休眠: $name"
        fi
    done < <(nmcli -t -f NAME,TYPE connection show 2>/dev/null || true)
fi
if [ -d /etc/polkit-1/localauthority/50-local.d ] || sudo mkdir -p /etc/polkit-1/localauthority/50-local.d 2>/dev/null; then
    sudo tee /etc/polkit-1/localauthority/50-local.d/50-yhcx-networkmanager.pkla >/dev/null <<'PKLA' || true
[Allow yhcx to manage NetworkManager]
Identity=unix-user:yhcx
Action=org.freedesktop.NetworkManager.*
ResultAny=yes
ResultInactive=yes
ResultActive=yes
PKLA
fi

# 4. 重启 Klipper 固件与触摸屏显示并验证
# 3b. 关闭打印机用不到、会空耗 CPU 的服务（声音服务 / 未接摄像头时的 crowsnest）
echo "[3b] 屏蔽 pulseaudio，禁用未使用的 crowsnest..."
sudo systemctl --global mask pulseaudio.service pulseaudio.socket 2>/dev/null || true
mkdir -p "$HOME/.config/pulse" && echo "autospawn = no" > "$HOME/.config/pulse/client.conf"
pkill -u "$(id -un)" -x pulseaudio 2>/dev/null || true
if ! ls /dev/video* >/dev/null 2>&1; then
    sudo systemctl disable --now crowsnest 2>/dev/null || true
fi
echo "[4/4] 重载服务并验证运行状态..."
if [ "$DO_CFG" -eq 1 ]; then
    curl -sf -X POST "http://127.0.0.1:7125/printer/firmware_restart" >/dev/null || true
    echo "    等待 Klipper 就绪..."
    for i in $(seq 1 25); do
        if curl -sf "http://127.0.0.1:7125/printer/info" | grep -q '"state": "ready"'; then
            echo "    [OK] Klipper 状态: ready"
            break
        fi
        sleep 0.5
    done
fi

if [ "$DO_UI" -eq 1 ]; then
    "$UI_DST/switch_ui.sh" simple
    for i in $(seq 1 25); do
        if curl -sf "http://localhost:8899/api/mode" | grep -q '"simple"'; then
            echo "    [OK] 极简工业触屏服务 (8899) 已就绪"
            break
        fi
        sleep 0.4
    done
fi

echo "============================================================"
echo " 部署完成！"
echo " - 触摸屏界面：已自动切换为极简工业界面（设置中可随时切回原 KlipperScreen）"
echo " - 局域网极简控制页：http://<打印机IP>:8899/"
echo " - 建议下一步：执行 9 点网床找平，或运行 tools/drift_test.py 做换向零漂移验收。"
echo "============================================================"
