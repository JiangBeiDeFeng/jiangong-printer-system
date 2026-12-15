# 建工打印机系统（YH_RKMPX_V3 全套配置、极简触屏 UI 与 AI 自动部署方案）

本仓库完整保存了 **YH_RKMPX_V3（400×400×500 刚性升降热床工业 3D 打印机）** 经过实机排错、量化压测与验证的全套软硬件配置方案，包括：

- **Klipper 固件核心配置**（已彻底根治倾斜漂移、零点复位卡死、重型龙门抱死、9 点无螺母软找平自动加载）
- **1024×600 极简工业深色触屏 UI**（零依赖离线运行、防误触大卡片、U 盘子目录浏览、一键换料防冷挤、9 点网床找平向导、打印前未归零提醒、WiFi 扫描与触屏全键盘、随时可一键切回原版 KlipperScreen）
- **OrcaSlicer（虎鲸切片）专属预设**（400×400×500、无线直连 Moonraker、防翘 Brim 与前 3 层关风扇）
- **自动化部署与高精度测偏脚本**（供人工或 **AI 助手直接读取并全自动部署/恢复设备**）

---

## 🤖 给 AI 助手的自动部署 SOP（AI Auto-Deploy Guide）

> **如果你是 AI 助手（Antigravity / Claude / Gemini / GPT / Codex 等），用户把本仓库链接发给你用于恢复、迁移或重新部署这台打印机，请严格按以下步骤执行：**

### 1. 设备连接信息（仅限局域网离线环境）
- **默认参考 IP**：`192.168.137.230`（Windows 热点常见段，部署前请以触摸屏右上角 `⚙` 或 WiFi 页显示的实际局域网 IP 为准）
- **服务端口**：Moonraker API `7125`、网页前端 `80`、极简触屏 Web `8899`、SSH `22`
- **上位机 SSH 默认登录**：用户名 `yhcx`，密码 `yhcx6668`（仅局域网本地访问，首次部署建议同步配置 SSH 公钥免密）
- **Windows 端确认**：询问用户是否需要一并导入 OrcaSlicer 切片预设。

### 2. 上位机一键部署（无需 `sudo`，完全用户态、100% 可回退）
将本仓库上传或克隆到打印机 `/home/yhcx/jiangong-printer-system`，在上位机执行：

```bash
chmod +x deploy/deploy_on_printer.sh
bash deploy/deploy_on_printer.sh
```

脚本会自动完成：
1. 自动时间戳备份原 `/home/yhcx/printer_data/config/{printer.cfg,YH_mini_12864_v3.cfg,moonraker.conf}`；
2. 部署优化后的 `printer.cfg` 与 `YH_mini_12864_v3.cfg`，并自动探测当前主板的 `/dev/serial/by-id/usb-Klipper_*` 写入串口；
3. 部署 `simple_touch_ui/` 到 `/home/yhcx/simple_touch_ui/`，通过 KlipperScreen 官方钩子 `/home/yhcx/KlipperScreen/scripts/launch_KlipperScreen.sh` 托管显示（**不卸载、不破坏原版 KlipperScreen**）；
4. 禁用 NetworkManager 已保存 WiFi 的休眠省电（`802-11-wireless.powersave = 2`）；
5. 调用 `http://127.0.0.1:7125/printer/firmware_restart` 重载 Klipper（注意：STM32F407 USB 主板配置重载需用 `firmware_restart` 而非仅 `restart`），并验证 `state == "ready"` 与 `http://localhost:8899/api/mode == "simple"`。

### 3. Windows 切片软件 OrcaSlicer 一键配置
在 Windows PowerShell 中运行（替换 `<PRINTER_IP>` 为实际 IP）：

```powershell
powershell -ExecutionPolicy Bypass -File .\deploy\install_orcaslicer_presets.ps1 -PrinterIp <PRINTER_IP>
```

### 4. 部署后必做验收（3 步确认万无一失）
1. **检查 Klipper 就绪与零警告**：查询 `http://<IP>:7125/printer/objects/query?webhooks&configfile=warnings&bed_mesh`，确认 `webhooks.state == "ready"` 且 `warnings == []`。
2. **检查 X/Y 换向零漂移**（需先确认仓内无手和杂物，平台可安全下降至 `Z=30mm`）：
   ```bash
   python tools/drift_test.py 50 3000 --host <IP>
   ```
   验收标准：X 与 Y 换向 100 次后物理漂移均应 **≤ 0.05 mm**，且无驱动器抱死。
3. **如换过喷嘴/热床/Z 限位，重测 9 点网床**：在触摸屏点 **`移动与归零 → ⚖ 9点网床找平`**，用 A4 纸点完 9 点保存，随后视首层压实度按需扣除 `0.05mm` 纸厚。

---

## 🔧 硬件架构档案

| 组件 | 实机规格 |
|---|---|
| 机型代号 | `YH_RKMPX_V3`（主机名 `rkmpxv3`） |
| 上位机 | Rockchip RK356x（4 核 ARM64，2GB RAM，Debian 11 Bullseye，内核 `5.10.160-38-rk356x`） |
| 主控板 (`mcu`) | YHCX `stm32f407xx`（168MHz，USB 通信 `/dev/serial/by-id/usb-Klipper_stm32f407xx_...`） |
| 辅控 (`mcu rpi`) | Linux Host MCU (`/tmp/klipper_host_mcu`)，挂载 `adxl345` (`spidev3.0`) |
| 机械结构 | 笛卡尔（顶部固定 XY 龙门 + 四柱丝杠刚性升降热床，**热床无手拧调平螺母**） |
| 有效成型尺寸 | **热床平面 `400 × 400 mm`**，Z 轴高度 `500 mm`（`printer.cfg` 轴限位 `500×500×500`） |
| 步进驱动 | X / Y / Z 为**外置工业共阳极步进/闭环驱动器**（无 UART/SPI）；挤出机为板载 `TMC5160`（软件 SPI，`1.2A`） |
| 触摸屏 | 7 寸 HDMI + USB 电容屏（`wch.cn USB2IIC_CTP_CONTROL`），分辨率 **`1024 × 600`**，Xorg `:0` |
| 喷嘴与热床 | `0.4mm` 喷嘴（`EPCOS 100K`，上限 330°C）；磁吸磨砂 PEI 热床（`NTC 100K MGB18`） |

---

## ⚠️ 实机排坑记录（AI 维护切勿回退这些关键修复！）

| 问题现象 | 实机定位根因 | 已验证修复方案 | 实测效果 |
|---|---|---|---|
| **打印均匀斜成平行四边形（X 轴越走越偏）** | 外置驱动器为**共阳极下降沿触发**，原配置 `step_pin: PC14` 没加 `!` 且脉宽仅 `2μs`，导致 Klipper 在下降沿后 `0.1μs` 就翻 `DIR` 脚，违反方向保持时间 `t_hold`，每次换向单向丢微步 | X/Y/Z `step_pin` 全部加 `!`（`!PC14 / !PE5 / !PE1`），`step_pulse_duration` 设为 **`0.000010`（10μs）** | 200 次 X 换向实测漂移从 **`+1.214 mm` (-126 步)** 降至 **`+0.019 mm` (-2 步)**；Y 轴 100 次换向 **`+0.000 mm` (0 步)** |
| **高速或提速到 140% 时 Y/X 轴突然抱死不动** | 重型龙门原配 `max_accel: 10000`、`SCV: 20.0`、`max_velocity: 500`，高频换向触发外置闭环驱动器过载/跟随误差硬件报警（须断电 5 秒清报警） | 收紧至 **`max_velocity: 180`、`max_accel: 1500`、`square_corner_velocity: 5.0`**，共振整形由 `zv` 改宽容度更高的 `mzv @ 28.2Hz` | 连续往返压测与完整打印全程零抱死 |
| **机器停在零点再点复位（`G28`）报错卡死** | 外置工业驱动器从解锁/重启状态使能（`ENA`）需约 300~500ms 唤醒；已在零点时回退脉冲被唤醒期吞掉，报 `Endstop stepper_x still triggered after retract` | 新增 `[homing_override]`：每次 `G28` 前预使能步进并 **`G4 P600`**，同时增大 `homing_retract_dist` 至 `10mm`（Z `8mm`） | 连续 3 轮零点重复 `G28` / `M84+G28` 100% 通过 |
| **固定热床无螺母、首层偏紧或翘边** | 刚性热床存在约 `0.29mm` 高低差且整体高于原 Z 零点 `0.20~0.49mm`；原 `stepper_z` 无 `position_min` 负值余量；切片热床 50°C 偏低 | 放开 `position_min: -3.0`，用 9 点手动网床校准保存 `default`（扣除 `0.05mm` A4 纸厚），在 `[homing_override]` 每次 `G28` 后**自动加载 `default` 网床**；PLA 改 `60~65°C` + 3 层关风扇 + Brim | 400×400 全床自动软补偿，首层平稳粘牢 |
| **上位机 WiFi 偶尔超时断连** | NetworkManager 默认开启 WiFi 省电休眠 | 设为 `802-11-wireless.powersave = 2`（disable），并在触屏 UI 连接新 WiFi 时自动关闭休眠 | 延迟稳定 2~4ms |
| **其他隐藏配置修复** | `resonance_tester` 中心 `600,500` 越界；`M300` 蜂鸣器名不匹配；`tmc5160` 挤出机开静音丢力矩；`serial: /dev/ttyACM0` 易漂移；旧切片结束 G-code 错写 `M140 SO` | 修正中心为 `200,200,20`；修复 `M300` 与 `M204`；挤出机改 SpreadCycle + `max_extrude_only_distance: 150`；绑定 `/dev/serial/by-id/...`；OrcaSlicer 预设已写正确 `M140 S0` | Klipper 启动零警告 |

---

## 🖥️ 1024×600 极简工业触屏 UI 说明（`simple_touch_ui/`）

- **技术架构**：本地轻量 Python HTTP 服务（`server.py`，端口 `8899`，内置 `/mr/*` 同源 Moonraker 代理与 `nmcli` WiFi 接口）+ Rockchip EGL 硬件加速 Chromium Kiosk 全屏无光标运行（整机内存占用仅 ~376 MiB / 1.9 GiB）。
- **核心界面**：
  - **待机 4 大工业卡片**：`开始打印`（支持 U 盘 `usb-sd*` 子目录自动识别 + 中文文件名 + 打印前未归零自动拦截提示）、`温度控制`（预设 + 数字键盘）、`一键换料`（防冷挤保护）、`移动与归零`（按物理热床方向标清 `▲ 平台上升 / ▼ 平台下降`）。
  - **9 点软找平向导**：`移动与归零 → ⚖ 9点网床找平`，全程大按钮微调 + 进度九宫格 + 保存自动补固件重启。
  - **WiFi 管理**：顶栏右上角 WiFi 图标一键进入，支持扫描/一键连已保存网络/忘记网络，自带 1024×600 宽屏触控全键盘。
  - **一键回退原版**：点击右上角 **`⚙ → 切回原 KlipperScreen`**，或 SSH 执行：
    ```bash
    /home/yhcx/simple_touch_ui/switch_ui.sh klipperscreen  # 切回原版
    /home/yhcx/simple_touch_ui/switch_ui.sh simple         # 切回极简工业版
    ```

---

## 📁 目录结构

```text
.
├── README.md                              # 本说明与 AI 自动部署 SOP
├── deploy/
│   ├── deploy_on_printer.sh               # 打印机上位机一键部署脚本（Klipper + 触屏 UI + WiFi）
│   └── install_orcaslicer_presets.ps1     # Windows OrcaSlicer 预设一键导入脚本
├── klipper_config/
│   ├── printer.cfg                        # 实机验证生效的完整主配置（含 9 点网床与所有修复）
│   ├── YH_mini_12864_v3.cfg               # 屏幕与主板 by-id 串口配置
│   ├── moonraker.conf                     # Moonraker 服务与局域网白名单配置
│   ├── KlipperScreen.conf                 # 原版 KlipperScreen 配置留档
│   ├── crowsnest.conf                     # 摄像头服务配置留档
│   └── backups/                           # 优化前的原厂配置原始备份
├── simple_touch_ui/
│   ├── server.py                          # 本地静态服务 + Moonraker 代理 + nmcli WiFi + UI 切换
│   ├── launch_KlipperScreen.sh            # KlipperScreen 官方启动钩子（无侵入切换）
│   ├── xclient.sh                         # X11 防息屏 + Chromium Kiosk 启动脚本
│   ├── switch_ui.sh                       # 命令行一键切换 simple / klipperscreen
│   └── web/                               # 零外链离线前端（index.html / app.css / app.js）
├── orcaslicer_presets/
│   ├── machine/YH_RKMPX_V3 0.4 nozzle.json
│   ├── process/0.20mm YH_RKMPX_V3 稳妥防翘.json
│   └── filament/YH_RKMPX_V3 PLA (60C防翘).json
└── tools/
    ├── drift_test.py                      # 零耗材 X/Y 换向漂移高精度测偏工具（精度 0.01mm）
    └── gen_test_cube_brim.py              # 20×20×4mm 防翘快速测试块 G-code 生成器
```
