#!/bin/bash
# The desktop session: X server, session bus, accessibility bus, Xfce, the user's own window
# (an xterm that stays in front), and T3 Code's driver started the way T3 Code starts it on X11.
# SSH sessions source ~/session.env to reach the same display and buses.
set -euo pipefail
export DISPLAY=:1 GTK_MODULES=gail:atk-bridge NO_AT_BRIDGE=0
Xvfb :1 -screen 0 1440x900x24 -nolisten tcp -ac &
for _ in $(seq 1 50); do xdpyinfo >/dev/null 2>&1 && break; sleep 0.1; done
eval "$(dbus-launch --sh-syntax)"
/usr/libexec/at-spi-bus-launcher --launch-immediately &
gsettings set org.gnome.desktop.interface toolkit-accessibility true 2>/dev/null || true
cat >"$HOME/session.env" <<EOF
export DISPLAY=$DISPLAY
export DBUS_SESSION_BUS_ADDRESS='$DBUS_SESSION_BUS_ADDRESS'
export GTK_MODULES=$GTK_MODULES
EOF
xfce4-session &
sleep 3
xterm -title "User's terminal" &
/opt/cua-driver/cua-driver telemetry disable >/dev/null
/opt/cua-driver/cua-driver serve --embedded --no-overlay --socket /tmp/cub-driver.sock \
  --host-bundle-id com.t3tools.t3code.server --permission-mode standard >/tmp/cub-driver.log 2>&1 &
wait
