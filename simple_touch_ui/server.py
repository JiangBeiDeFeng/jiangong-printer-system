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
        "mode": read_mode(),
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


def connect_wifi(ssid: str, password: str = "", use_saved: bool = False):
    ssid = (ssid or "").strip()
    if not ssid:
        return {"ok": False, "error": "WiFi 名称不能为空"}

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

        # Automatically disable WiFi power-save on the newly connected profile
        subprocess.run(
            ["nmcli", "connection", "modify", ssid, "802-11-wireless.powersave", "2"],
            capture_output=True, text=True, timeout=6
        )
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
            with urlopen(req, timeout=15) as resp:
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
    server = ReusableHTTPServer((HOST, PORT), TouchUIHandler)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
