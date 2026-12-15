#!/usr/bin/env python3
"""Precision zero-filament reversal drift test via Moonraker + Klipper GET_POSITION."""

import argparse
import json
import re
import sys
import urllib.parse
import urllib.request

MR = "http://192.168.137.230:7125"
STEPS_PER_MM = 3200.0 / 30.8425  # 103.7529 steps/mm


def mr_get(path):
    req = urllib.request.Request(MR + path)
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.loads(r.read().decode("utf-8"))


def gcode(script, timeout=60):
    q = urllib.parse.urlencode({"script": script})
    req = urllib.request.Request(f"{MR}/printer/gcode/script?{q}", method="POST")
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


def get_mcu_pos():
    gcode("M400\nGET_POSITION", timeout=30)
    store = mr_get("/server/gcode_store?count=8")["result"]["gcode_store"]
    for item in reversed(store):
        msg = item.get("message", "")
        if "mcu:" in msg and "stepper_x:" in msg:
            m_x = re.search(r"stepper_x:(-?\d+)", msg)
            m_y = re.search(r"stepper_y:(-?\d+)", msg)
            if m_x and m_y:
                return int(m_x.group(1)), int(m_y.group(1)), msg
    raise RuntimeError("Could not parse GET_POSITION from gcode_store")


def run_axis_test(axis: str, cycles: int = 150, feed: int = 3600):
    print(f"\n=== Testing {axis.upper()} axis: {cycles} cycles ({cycles*2} reversals) @ F{feed} ===")
    gcode(f"G28 {axis.upper()}")
    x0, y0, _ = get_mcu_pos()
    base = x0 if axis == "x" else y0
    print(f"Baseline MCU {axis}: {base} steps")

    # Build rapid back-and-forth moves (20mm stroke, 100 <-> 120)
    moves = ["G90", f"G1 {axis.upper()}100 F3000"]
    for _ in range(cycles):
        moves.append(f"G1 {axis.upper()}120 F{feed}")
        moves.append(f"G1 {axis.upper()}100 F{feed}")
    moves.append(f"G1 {axis.upper()}20 F3000")
    moves.append("M400")
    gcode("\n".join(moves), timeout=180)

    # Re-home axis to physical endstop and compare MCU step counter
    gcode(f"G28 {axis.upper()}")
    x1, y1, raw = get_mcu_pos()
    after = x1 if axis == "x" else y1
    delta_steps = after - base
    # If physical head drifted +D mm (away from 0), re-homing had to step -D mm extra, so delta_steps < 0
    drift_mm = -delta_steps / STEPS_PER_MM
    print(f"After MCU {axis}:    {after} steps")
    print(f"Delta MCU steps:  {delta_steps:+d} steps")
    print(f"PHYSICAL DRIFT:   {drift_mm:+.3f} mm  (positive = drifted away from 0, negative = drifted toward 0)")
    print(f"Per reversal:     {drift_mm / (cycles * 2):+.5f} mm ({-delta_steps / (cycles * 2):+.3f} microsteps/rev)")
    return drift_mm, delta_steps


def main():
    global MR
    ap = argparse.ArgumentParser(description="Zero-filament X/Y reversal drift diagnostic")
    ap.add_argument("cycles", nargs="?", type=int, default=50)
    ap.add_argument("feed", nargs="?", type=int, default=3000)
    ap.add_argument("--host", default="192.168.137.230", help="Printer IP or hostname")
    ap.add_argument("--x-only", action="store_true")
    ap.add_argument("--y-only", action="store_true")
    args = ap.parse_args()
    MR = f"http://{args.host}:7125"
    cycles, feed, x_only, y_only = args.cycles, args.feed, args.x_only, args.y_only

    if x_only:
        print("X-ONLY mode: homing X only (Y and Z untouched)...")
        gcode("G28 X\nM400", timeout=30)
    else:
        print("Homing all axes & dropping platform to safe Z=30mm...")
        gcode("G28\nG90\nG1 Z30 F300\nG1 X100 Y100 F3000\nM400", timeout=60)

    dx = dy = None
    if not y_only:
        gcode("G28 X")
        rx0, _, _ = get_mcu_pos()
        gcode("G1 X20 F3000\nG28 X")
        rx1, _, _ = get_mcu_pos()
        print(f"X endstop repeatability (0 cycles): {-(rx1 - rx0)/STEPS_PER_MM:+.4f} mm ({rx1 - rx0:+d} steps)")
        dx, _ = run_axis_test("x", cycles=cycles, feed=feed)
    if not x_only:
        gcode("G28 Y")
        _, ry0, _ = get_mcu_pos()
        gcode("G1 Y20 F3000\nG28 Y")
        _, ry1, _ = get_mcu_pos()
        print(f"Y endstop repeatability (0 cycles): {-(ry1 - ry0)/STEPS_PER_MM:+.4f} mm ({ry1 - ry0:+d} steps)")
        dy, _ = run_axis_test("y", cycles=cycles, feed=feed)

    print("\n================ SUMMARY ================")
    if dx is not None:
        print(f"X drift after {cycles*2} reversals: {dx:+.3f} mm")
    if dy is not None:
        print(f"Y drift after {cycles*2} reversals: {dy:+.3f} mm")


if __name__ == "__main__":
    main()
