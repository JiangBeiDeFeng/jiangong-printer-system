#!/usr/bin/env python3
"""Lightweight local static + UI control server for YH_RKMPX_V3 Simple Touch UI."""

import json
import os
import re
import signal
import socket
import subprocess
import threading
import time
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse
from urllib.request import Request, urlopen
from urllib.error import HTTPError, URLError

BASE_DIR = Path(__file__).resolve().parent
WEB_DIR = BASE_DIR / "web"
MODE_FILE = BASE_DIR / "ui_mode"
GCODES_DIR = Path("/home/yhcx/printer_data/gcodes")
HOST = "0.0.0.0"
PORT = int(os.environ.get("SIMPLE_UI_PORT", "8899"))


def read_mode() -> str:
    try:
        m = MODE_FILE.read_text(encoding="utf-8").strip()
        if m in ("simple", "klipperscreen"):
            return m
    except OSError:
        pass
    return "simple"


def read_machine_name() -> str:
    name_file = BASE_DIR / "machine_name"
    try:
        n = name_file.read_text(encoding="utf-8").strip()
        if n:
            return n
    except OSError:
        pass
    return "YH_RKMPX_V3"


def write_mode(mode: str) -> None:
    MODE_FILE.write_text(mode + "\n", encoding="utf-8")


def get_usb_mounts():
    """Return list of mounted USB directories inside gcodes (usb-sd* or labeled mountpoints)."""
    mounts = []
    if not GCODES_DIR.is_dir():
        return mounts
    for entry in sorted(GCODES_DIR.iterdir()):
        if not entry.is_dir() or entry.name.startswith("."):
            continue
        is_mount = os.path.ismount(str(entry))
        if not is_mount and not entry.name.startswith("usb-"):
            continue
        has_items = False
        try:
            for child in entry.iterdir():
                if not child.name.startswith("."):
                    has_items = True
                    break
        except OSError:
            has_items = False
        if is_mount or has_items:
            mounts.append({
                "name": entry.name,
                "mounted": is_mount,
                "has_items": has_items,
            })
    return mounts


def get_sys_extra():
    ip = "127.0.0.1"
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("192.168.137.1", 80))
        ip = s.getsockname()[0]
        s.close()
    except OSError:
        try:
            out = subprocess.check_output(["hostname", "-I"], text=True, timeout=2).strip()
            if out:
                ip = out.split()[0]
        except Exception:
            pass

    ssid = ""
    try:
        ssid = subprocess.check_output(["iwgetid", "-r"], text=True, timeout=2).strip()
    except Exception:
        pass

    return {
        "ip": ip,
        "ssid": ssid,
        "hostname": socket.gethostname(),
        "machine_name": read_machine_name(),
        "mode": read_mode(),
        "auto_wifi": _WIFI_AUTOCONNECT_STATE,
    }


def _split_nmcli(line: str):
    return [p.replace(r"\:", ":").replace(r"\\", "\\") for p in re.split(r"(?<!\\):", line)]


def list_wifi_networks(rescan: bool = False):
    saved = set()
    try:
        out = subprocess.check_output(
            ["nmcli", "-t", "-f", "NAME,TYPE", "connection", "show"],
            text=True, timeout=6
        )
        for line in out.splitlines():
            parts = _split_nmcli(line)
            if len(parts) >= 2 and parts[1] == "802-11-wireless" and parts[0]:
                saved.add(parts[0])
    except Exception:
        pass

    cmd = ["nmcli", "-t", "-f", "IN-USE,SSID,SIGNAL,SECURITY", "device", "wifi", "list"]
    if rescan:
        cmd += ["--rescan", "yes"]

    nets = {}
    try:
        out = subprocess.check_output(cmd, text=True, timeout=15)
        for line in out.splitlines():
            parts = _split_nmcli(line)
            if len(parts) < 4:
                continue
            in_use = (parts[0].strip() == "*")
            ssid = parts[1].strip()
            if not ssid:
                continue
            try:
                sig = int(parts[2].strip() or "0")
            except ValueError:
                sig = 0
            sec = parts[3].strip()
            prev = nets.get(ssid)
            if prev is None or in_use or (not prev["in_use"] and sig > prev["signal"]):
                nets[ssid] = {
                    "ssid": ssid,
                    "signal": sig,
                    "security": sec,
                    "in_use": in_use,
                    "saved": ssid in saved,
                }
    except Exception as e:
        return {"ok": False, "error": str(e), "networks": [], "sys": get_sys_extra()}

    # Include saved networks even if currently out of range / hidden
    for s_name in saved:
        if s_name not in nets:
            nets[s_name] = {
                "ssid": s_name,
                "signal": 0,
                "security": "已保存",
                "in_use": False,
                "saved": True,
                "out_of_range": True,
            }

    ordered = sorted(
        nets.values(),
        key=lambda n: (not n["in_use"], n.get("out_of_range", False), not n["saved"], -n["signal"], n["ssid"]),
    )
    return {"ok": True, "networks": ordered, "sys": get_sys_extra()}


_WIFI_LOCK = threading.Lock()
_WIFI_AUTOCONNECT_STATE = {"enabled": True, "last_action": ""}


def _get_saved_wifi_profiles():
    """Return list of (profile_name, ssid) for all saved 802-11-wireless connections."""
    profiles = []
    try:
        out = subprocess.check_output(
            ["nmcli", "-t", "-f", "NAME,TYPE", "connection", "show"],
            text=True, timeout=6
        )
        for line in out.splitlines():
            parts = _split_nmcli(line)
            if len(parts) >= 2 and parts[1] == "802-11-wireless" and parts[0]:
                name = parts[0]
                ssid = name
                try:
                    s = subprocess.check_output(
                        ["nmcli", "-g", "802-11-wireless.ssid", "connection", "show", "id", name],
                        text=True, timeout=4
                    ).strip()
                    if s:
                        ssid = s
                except Exception:
                    pass
                profiles.append((name, ssid))
    except Exception:
        pass
    return profiles


def _harden_wifi_profile(profile_name: str):
    """Enable infinite autoconnect and disable WiFi power-save on a saved profile."""
    try:
        subprocess.run(
            [
                "nmcli", "connection", "modify", "id", profile_name,
                "connection.autoconnect", "yes",
                "connection.autoconnect-retries", "0",
                "802-11-wireless.powersave", "2",
            ],
            capture_output=True, text=True, timeout=6
        )
    except Exception:
        pass


def _ensure_all_saved_wifi_autoconnect():
    for name, _ in _get_saved_wifi_profiles():
        _harden_wifi_profile(name)


def _get_wlan0_state():
    try:
        out = subprocess.check_output(
            ["nmcli", "-t", "-f", "DEVICE,STATE", "device"],
            text=True, timeout=5
        )
        for line in out.splitlines():
            parts = _split_nmcli(line)
            if len(parts) >= 2 and parts[0] == "wlan0":
                return parts[1].strip().lower()
    except Exception:
        pass
    return "unknown"


def wifi_autoconnect_once():
    """If wlan0 is disconnected, scan nearby WiFi and auto-connect to the strongest saved profile."""
    if not _WIFI_LOCK.acquire(blocking=False):
        return
    try:
        st = _get_wlan0_state()
        if st in ("connected", "connecting", "activating") or st.startswith("connecting"):
            return
        if st == "unavailable":
            subprocess.run(["nmcli", "radio", "wifi", "on"], capture_output=True, text=True, timeout=5)
            time.sleep(1.5)

        profiles = _get_saved_wifi_profiles()
        if not profiles:
            return

        # Map ssid -> profile_name (and also match profile_name directly)
        ssid_to_profile = {}
        for name, ssid in profiles:
            ssid_to_profile[ssid] = name
            ssid_to_profile.setdefault(name, name)

        out = subprocess.check_output(
            ["nmcli", "-t", "-f", "SSID,SIGNAL", "device", "wifi", "list", "--rescan", "yes"],
            text=True, timeout=18
        )
        best = None  # (signal_int, ssid, profile_name)
        for line in out.splitlines():
            parts = _split_nmcli(line)
            if len(parts) < 2:
                continue
            ssid = parts[0].strip()
            if not ssid or ssid not in ssid_to_profile:
                continue
            try:
                sig = int(parts[1].strip() or "0")
            except ValueError:
                sig = 0
            if best is None or sig > best[0]:
                best = (sig, ssid, ssid_to_profile[ssid])

        if best is not None:
            sig, ssid, prof = best
            _harden_wifi_profile(prof)
            res = subprocess.run(
                ["nmcli", "connection", "up", "id", prof],
                capture_output=True, text=True, timeout=25
            )
            if res.returncode == 0:
                _WIFI_AUTOCONNECT_STATE["last_action"] = f"已自动连接 {ssid} ({sig}%)"
            else:
                _WIFI_AUTOCONNECT_STATE["last_action"] = f"尝试重连 {ssid} 失败"
    except Exception:
        pass
    finally:
        _WIFI_LOCK.release()


def wifi_autoconnect_loop():
    """Background watcher: automatically connects to nearby saved WiFi whenever disconnected."""
    time.sleep(6)
    _ensure_all_saved_wifi_autoconnect()
    while True:
        wifi_autoconnect_once()
        time.sleep(20)


def connect_wifi(ssid: str, password: str = "", use_saved: bool = False):
    ssid = (ssid or "").strip()
    if not ssid:
        return {"ok": False, "error": "WiFi 名称不能为空"}

    with _WIFI_LOCK:
        try:
            if use_saved:
                res = subprocess.run(
                    ["nmcli", "connection", "up", "id", ssid],
                    capture_output=True, text=True, timeout=25
                )
            else:
                # Remove stale profile with same SSID when re-entering password to avoid nmcli conflict
                subprocess.run(["nmcli", "connection", "delete", "id", ssid], capture_output=True, text=True, timeout=6)
                cmd = ["nmcli", "device", "wifi", "connect", ssid]
                if password:
                    cmd += ["password", password]
                res = subprocess.run(cmd, capture_output=True, text=True, timeout=28)

            if res.returncode != 0:
                err = (res.stderr or res.stdout or "连接失败").strip()
                return {"ok": False, "error": err}

            # Enable infinite auto-reconnect & disable WiFi power-save on the connected profile
            _harden_wifi_profile(ssid)
            time.sleep(0.8)
            return {"ok": True, "sys": get_sys_extra()}
        except subprocess.TimeoutExpired:
            return {"ok": False, "error": "连接超时，请检查密码或信号强度"}
        except Exception as e:
            return {"ok": False, "error": str(e)}


def forget_wifi(ssid: str):
    ssid = (ssid or "").strip()
    if not ssid:
        return {"ok": False, "error": "WiFi 名称不能为空"}
    with _WIFI_LOCK:
        try:
            res = subprocess.run(["nmcli", "connection", "delete", "id", ssid], capture_output=True, text=True, timeout=8)
            if res.returncode != 0:
                return {"ok": False, "error": (res.stderr or res.stdout or "删除失败").strip()}
            return {"ok": True}
        except Exception as e:
            return {"ok": False, "error": str(e)}


def trigger_ui_restart(target_mode: str):
    """Switch mode file and stop the active X11 client so systemd restarts cleanly."""
    write_mode(target_mode)

    def _restart():
        time.sleep(0.35)
        # Gracefully close whichever X client is active; KlipperScreen.service has Restart=always
        subprocess.run(["pkill", "-f", "simple_touch_ui/chromium_profile"], check=False)
        subprocess.run(["pkill", "-f", "/home/yhcx/KlipperScreen/screen.py"], check=False)
        time.sleep(0.5)
        # If this server is still alive when switching away from simple, terminate cleanly
        if target_mode == "klipperscreen":
            os.kill(os.getpid(), signal.SIGTERM)

    threading.Thread(target=_restart, daemon=True).start()


class TouchUIHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(WEB_DIR), **kwargs)

    def log_message(self, format, *args):
        # Keep logs quiet unless error
        pass

    def end_headers(self):
        self.send_header("Cache-Control", "no-store, no-cache, must-revalidate")
        self.send_header("Pragma", "no-cache")
        self.send_header("Access-Control-Allow-Origin", "*")
        super().end_headers()

    def _send_json(self, data, status=200):
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.end_headers()

    def _proxy_moonraker(self, method: str):
        # Forward /mr/... -> http://127.0.0.1:7125/... (same-origin, zero CORS issues)
        target_path = self.path[3:] or "/"
        url = f"http://127.0.0.1:7125{target_path}"
        length = int(self.headers.get("Content-Length", "0") or "0")
        body = self.rfile.read(length) if length > 0 else None
        headers = {}
        ct = self.headers.get("Content-Type")
        if ct:
            headers["Content-Type"] = ct
        req = Request(url, data=body, headers=headers, method=method)
        try:
            proxy_timeout = 300 if "gcode/script" in target_path else 30
            with urlopen(req, timeout=proxy_timeout) as resp:
                data = resp.read()
                self.send_response(resp.status)
                self.send_header("Content-Type", resp.headers.get("Content-Type", "application/json"))
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
        except HTTPError as e:
            data = e.read()
            self.send_response(e.code)
            self.send_header("Content-Type", e.headers.get("Content-Type", "application/json"))
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        except URLError as e:
            self._send_json({"error": str(e)}, 502)

    def do_GET(self):
        parsed = urlparse(self.path)
        if parsed.path.startswith("/mr/"):
            return self._proxy_moonraker("GET")
        if parsed.path == "/api/mode":
            return self._send_json({"mode": read_mode()})
        if parsed.path == "/api/usb-status":
            return self._send_json({"mounts": get_usb_mounts()})
        if parsed.path == "/api/sys-extra":
            return self._send_json(get_sys_extra())
        if parsed.path == "/api/wifi/list":
            qs = parse_qs(parsed.query)
            rescan = qs.get("rescan", ["0"])[0] == "1"
            return self._send_json(list_wifi_networks(rescan=rescan))
        return super().do_GET()

    def do_POST(self):
        parsed = urlparse(self.path)
        if parsed.path.startswith("/mr/"):
            return self._proxy_moonraker("POST")
        if parsed.path in ("/api/wifi/connect", "/api/wifi/forget", "/api/switch-ui"):
            length = int(self.headers.get("Content-Length", "0") or "0")
            raw = self.rfile.read(length) if length > 0 else b"{}"
            try:
                payload = json.loads(raw.decode("utf-8"))
            except Exception:
                return self._send_json({"ok": False, "error": "invalid json"}, 400)
            if parsed.path == "/api/wifi/connect":
                return self._send_json(connect_wifi(
                    payload.get("ssid", ""),
                    payload.get("password", ""),
                    bool(payload.get("use_saved", False)),
                ))
            if parsed.path == "/api/wifi/forget":
                return self._send_json(forget_wifi(payload.get("ssid", "")))
            target = payload.get("mode", "")
            if target not in ("simple", "klipperscreen"):
                return self._send_json({"ok": False, "error": "invalid mode"}, 400)
            trigger_ui_restart(target)
            return self._send_json({"ok": True, "mode": target})
        return self._send_json({"ok": False, "error": "not found"}, 404)


class ReusableHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True


def main():
    if not MODE_FILE.exists():
        write_mode("simple")
    threading.Thread(target=wifi_autoconnect_loop, daemon=True).start()
    server = ReusableHTTPServer((HOST, PORT), TouchUIHandler)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
