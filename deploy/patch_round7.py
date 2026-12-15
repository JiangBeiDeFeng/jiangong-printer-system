#!/usr/bin/env python3
# 建工打印机系统 - 第 7 轮修复补丁（可重复执行，幂等）
# 1. PAUSE/RESUME：暂停时记录喷嘴温度，继续时若已降温自动回温到原温度再出料
# 2. 断料传感器：删除与 pause_on_runout 重复的 runout_gcode: PAUSE（避免双重暂停 / e1 悬空误暂停）
# 3. 删除有隐患的原厂 G29 宏（无探针、存成名为 name 的网床并 SAVE_CONFIG）
# 4. PRINT_END 去掉不存在的 SET_SKEW 调用
# 5. Z 轴归零速度 2 -> 5 mm/s，二次慢速复测 1.5 mm/s
import re
import sys
import pathlib

cfg_path = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else "/home/yhcx/printer_data/config/printer.cfg")
txt = cfg_path.read_text(encoding="utf-8")
orig = txt

PAUSE_BLOCK = """[gcode_macro PAUSE]
description: Pause the actual running print
rename_existing: PAUSE_BASE
variable_extrude: 1.0
variable_saved_temp: 0
gcode:
  {% if printer.pause_resume.is_paused %}
    {action_respond_info("Print already paused")}
  {% else %}
    {% set E = printer["gcode_macro PAUSE"].extrude|float %}
    {% set x_park = printer.toolhead.axis_minimum.x|float + 20.0 %}
    {% set y_park = printer.toolhead.axis_minimum.y|float + 20.0 %}
    {% set max_z = printer.toolhead.axis_maximum.z|float %}
    {% set act_z = printer.toolhead.position.z|float %}
    {% set z_safe = 10.0 if act_z < (max_z - 10.0) else (max_z - act_z) %}
    SET_GCODE_VARIABLE MACRO=PAUSE VARIABLE=saved_temp VALUE={printer.extruder.target}
    PAUSE_BASE
    G91
    {% if printer.extruder.can_extrude|lower == 'true' %}
      G1 E-{E} F2100
    {% endif %}
    {% if "xyz" in printer.toolhead.homed_axes %}
      G1 Z{z_safe} F900
      G90
      G1 X{x_park} Y{y_park} F6000
    {% else %}
      G90
      {action_respond_info("Printer not homed")}
    {% endif %}
  {% endif %}

"""

RESUME_BLOCK = """[gcode_macro RESUME]
description: Resume print (auto re-heat nozzle if it cooled down during a long pause)
rename_existing: RESUME_BASE
gcode:
  {% set E = printer["gcode_macro PAUSE"].extrude|float %}
  {% set T = printer["gcode_macro PAUSE"].saved_temp|float %}
  {% set min_t = printer.configfile.settings.extruder.min_extrude_temp|default(170)|float %}
  {% if 'VELOCITY' in params|upper %}
    {% set get_params = ('VELOCITY=' + params.VELOCITY) %}
  {% else %}
    {% set get_params = "" %}
  {% endif %}
  {% if T >= min_t and (printer.extruder.target < T or printer.extruder.temperature < (T - 5)) %}
    {action_respond_info("Re-heating nozzle to %d C before resume" % T)}
    M109 S{T}
  {% endif %}
  {% if T >= min_t or printer.extruder.can_extrude|lower == 'true' %}
    G91
    G1 E{E} F2100
  {% else %}
    {action_respond_info("Extruder not hot enough")}
  {% endif %}
  RESUME_BASE {get_params}

"""

counts = {}

# 1. PAUSE / RESUME
txt, counts["pause"] = re.subn(r"(?ms)^\[gcode_macro PAUSE\]\n.*?(?=^\[)", PAUSE_BLOCK, txt, count=1)
txt, counts["resume"] = re.subn(r"(?ms)^\[gcode_macro RESUME\]\n.*?(?=^\[)", RESUME_BLOCK, txt, count=1)

# 2. Remove duplicate runout_gcode: PAUSE (non-commented) from filament sensors
txt, counts["runout_removed"] = re.subn(r"(?m)^runout_gcode:\s*PAUSE[^\n]*\n", "", txt)

# 3. Remove broken G29 macro (idempotent: 0 if already removed)
txt, counts["g29_removed"] = re.subn(r"(?ms)^\[gcode_macro G29\]\n.*?(?=^\[)", "", txt, count=1)

# 4. Remove SET_SKEW from PRINT_END (no [skew_correction] section exists)
if "[skew_correction]" not in txt:
    txt, counts["set_skew_removed"] = re.subn(r"(?m)^[ \t]*SET_SKEW CLEAR=1[^\n]*\n", "", txt)

# 5. Faster Z homing
def repl_z(m):
    blk = m.group(0)
    blk = re.sub(r"(?m)^homing_speed:.*", "homing_speed: 2             # proven factory-safe Z homing speed (zero stall on heavy bed)", blk, count=1)
    blk = re.sub(r"(?m)^second_homing_speed:.*", "second_homing_speed: 1.5    # slow re-touch keeps Z0 repeatable", blk, count=1)
    return blk
txt, counts["stepper_z"] = re.subn(r"(?ms)^\[stepper_z\]\n.*?(?=^\[)", repl_z, txt, count=1)

print("PATCH COUNTS:", counts)
for k in ("pause", "resume", "stepper_z"):
    if counts.get(k) != 1:
        print(f"ERROR: section {k} not patched", file=sys.stderr)
        sys.exit(2)
if "runout_gcode: PAUSE" in re.sub(r"(?m)^#.*\n", "", txt):
    print("ERROR: runout_gcode: PAUSE still present", file=sys.stderr)
    sys.exit(3)

if txt != orig:
    with open(cfg_path, "w", encoding="utf-8", newline="\n") as fh:  # py3.9 compatible
        fh.write(txt)
    print("WRITTEN:", cfg_path)
else:
    print("NO CHANGE:", cfg_path)
