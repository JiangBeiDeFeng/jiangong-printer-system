#!/bin/bash
# Quick helper to switch touchscreen UI between 'simple' and 'klipperscreen'
UI_DIR="/home/yhcx/simple_touch_ui"
TARGET="${1:-simple}"

if [ "$TARGET" != "simple" ] && [ "$TARGET" != "klipperscreen" ]; then
    echo "Usage: $0 [simple|klipperscreen]"
    exit 1
fi

echo "$TARGET" > "$UI_DIR/ui_mode"
pkill -f "simple_touch_ui/chromium_profile" 2>/dev/null || true
pkill -f "/home/yhcx/KlipperScreen/screen.py" 2>/dev/null || true
echo "Switched UI mode to: $TARGET (display service will restart in ~2s)"
