#!/usr/bin/env python3
"""
建工打印机系统 - 第 8 轮实测校准与 500x500 全尺寸解锁补丁（Py3.9+ 兼容、幂等）
1. 实测校准值（原视频复核）：rotation_distance = 5.28 (~108% of 5.68), pressure_advance = 0.040
2. 安全温限：extruder max_temp = 300, heater_bed max_temp = 120
3. 500x500 全尺寸网床与参考点：bed_mesh 40..460, bed_screws 50..450, resonance_tester/LEVEL_POINT center 250,250
"""
import pathlib
import re
import sys

cfg_path = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else "/home/yhcx/printer_data/config/printer.cfg")
txt = cfg_path.read_text(encoding="utf-8")
orig = txt
counts = {}

def repl_ext(m):
    blk = m.group(0)
    blk = re.sub(r"(?m)^rotation_distance:.*", "rotation_distance: 5.28     # calibrated from HD flow test plate (108% block = fully fused smooth top, zero over-extrusion)", blk, count=1)
    blk = re.sub(r"(?m)^pressure_advance:.*", "pressure_advance: 0.040     # calibrated from HD PA tower plate (block #3 = sharpest 90-deg corners)", blk, count=1)
    blk = re.sub(r"(?m)^max_temp:.*", "max_temp: 300               # safe ceiling for EPCOS 100K thermistor on all-metal hotend", blk, count=1)
    return blk
txt, counts["extruder"] = re.subn(r"(?ms)^\[extruder\]\n.*?(?=^\[)", repl_ext, txt, count=1)

def repl_bed(m):
    return re.sub(r"(?m)^max_temp:.*", "max_temp: 120               # protects magnetic PEI sheet from demagnetizing", m.group(0), count=1)
txt, counts["heater_bed"] = re.subn(r"(?ms)^\[heater_bed\]\n.*?(?=^\[)", repl_bed, txt, count=1)

def repl_mesh(m):
    blk = m.group(0)
    blk = re.sub(r"(?m)^mesh_min:.*", "mesh_min: 40, 40", blk, count=1)
    blk = re.sub(r"(?m)^mesh_max:.*", "mesh_max: 460, 460          # full 500x500 printable bed coverage", blk, count=1)
    return blk
txt, counts["bed_mesh"] = re.subn(r"(?ms)^\[bed_mesh\]\n.*?(?=^\[)", repl_mesh, txt, count=1)

def repl_screws(m):
    blk = m.group(0)
    blk = re.sub(r"(?m)^screw1:.*", "screw1: 50, 50", blk, count=1)
    blk = re.sub(r"(?m)^screw2:.*", "screw2: 450, 50", blk, count=1)
    blk = re.sub(r"(?m)^screw3:.*", "screw3: 450, 450", blk, count=1)
    blk = re.sub(r"(?m)^screw4:.*", "screw4: 50, 450", blk, count=1)
    return blk
txt, counts["bed_screws"] = re.subn(r"(?ms)^\[bed_screws\]\n.*?(?=^\[)", repl_screws, txt, count=1)

def repl_res(m):
    return re.sub(r"(?m)^probe_points:.*", "probe_points: 250, 250, 20  # 500x500 bed center", m.group(0), count=1)
txt, counts["resonance_tester"] = re.subn(r"(?ms)^\[resonance_tester\]\n.*?(?=^\[)", repl_res, txt, count=1)

def repl_lvl(m):
    blk = m.group(0)
    blk = re.sub(r"params\.X\|default\(\d+\)", "params.X|default(250)", blk, count=1)
    blk = re.sub(r"params\.Y\|default\(\d+\)", "params.Y|default(250)", blk, count=1)
    return blk
txt, counts["level_point"] = re.subn(r"(?ms)^\[gcode_macro LEVEL_POINT\]\n.*?(?=^\[)", repl_lvl, txt, count=1)

print("ROUND8 COUNTS:", counts)
for k, v in counts.items():
    if v != 1:
        print(f"ERROR: {k} count={v}", file=sys.stderr)
        sys.exit(2)

if txt != orig:
    with open(cfg_path, "w", encoding="utf-8", newline="\n") as fh:
        fh.write(txt)
    print("WRITTEN:", cfg_path)
else:
    print("NO CHANGE:", cfg_path)
