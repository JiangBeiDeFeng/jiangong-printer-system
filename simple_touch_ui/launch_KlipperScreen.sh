#!/bin/bash
UI_DIR="/home/yhcx/simple_touch_ui"
MODE_FILE="$UI_DIR/ui_mode"
MODE="simple"
if [ -f "$MODE_FILE" ]; then
    MODE=$(tr -d ' \r\n' < "$MODE_FILE")
fi

if [ "$MODE" = "klipperscreen" ]; then
    echo "Launching stock KlipperScreen..."
    exec /usr/bin/xinit $KS_XCLIENT
fi

echo "Launching YH_RKMPX_V3 Simple Touch UI..."
# Ensure no leftover server on port 8899
pkill -f "$UI_DIR/server.py" 2>/dev/null || true
sleep 0.2

/usr/bin/python3 "$UI_DIR/server.py" >> "$UI_DIR/server.log" 2>&1 &
SERVER_PID=$!
XINIT_PID=""

cleanup() {
    [ -n "$XINIT_PID" ] && kill "$XINIT_PID" 2>/dev/null || true
    kill "$SERVER_PID" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

for i in $(seq 1 30); do
    if curl -sf http://localhost:8899/api/mode >/dev/null 2>&1; then
        break
    fi
    sleep 0.1
done

/usr/bin/xinit "$UI_DIR/xclient.sh" -- -nocursor &
XINIT_PID=$!
wait "$XINIT_PID"
exit $?
