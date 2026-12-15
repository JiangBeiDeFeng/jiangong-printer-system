#!/bin/bash
# Disable screen blanking / DPMS (keep touchscreen always on)
xset s off 2>/dev/null || true
xset -dpms 2>/dev/null || true
xset s noblank 2>/dev/null || true

# Wait briefly for Moonraker on cold boot
for i in $(seq 1 40); do
    if curl -sf http://127.0.0.1:7125/server/info >/dev/null 2>&1; then
        break
    fi
    sleep 0.2
done

PROFILE_DIR="/home/yhcx/simple_touch_ui/chromium_profile"
mkdir -p "$PROFILE_DIR/Default"

# Prevent "Restore pages?" bubble after power cut
if [ -f "$PROFILE_DIR/Default/Preferences" ]; then
    sed -i 's/"exited_cleanly":false/"exited_cleanly":true/g; s/"exit_type":"Crashed"/"exit_type":"Normal"/g' "$PROFILE_DIR/Default/Preferences" 2>/dev/null || true
fi

# Auto-detect display resolution (supports 1024x600, 1280x720, 1920x1080, etc.)
RES=$(xrandr 2>/dev/null | awk '/\*/ {print $1; exit}')
WIN_W=$(echo "$RES" | cut -dx -f1)
WIN_H=$(echo "$RES" | cut -dx -f2)
WIN_W=${WIN_W:-1024}
WIN_H=${WIN_H:-600}

exec /usr/bin/chromium \
    --kiosk \
    --disable-gpu \
    --disable-gpu-compositing \
    --disable-gpu-rasterization \
    --user-data-dir="$PROFILE_DIR" \
    --window-position=0,0 \
    --window-size="${WIN_W},${WIN_H}" \
    --force-device-scale-factor=1 \
    --no-first-run \
    --noerrdialogs \
    --disable-infobars \
    --disable-translate \
    --disable-features=TranslateUI,OverscrollHistoryNavigation \
    --disable-pinch \
    --overscroll-history-navigation=0 \
    --disable-session-crashed-bubble \
    --disable-background-networking \
    --disable-component-update \
    --disable-sync \
    --check-for-update-interval=31536000 \
    --touch-events=enabled \
    --autoplay-policy=no-user-gesture-required \
    "http://localhost:8899/"
