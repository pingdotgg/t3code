#!/usr/bin/env bash
# Run as root on the server's machine, after the zone's own setup (fork/ultra/setup.sh), from a root-owned copy of fork/push
# and fork/ultra/zone.sh beside it; again after a change:
#   INVAPP_ZONE=<zone> INVAPP_PORT=<port> bash setup.sh
# A user that runs the zone's push sender and nothing else, its rule, its program and its units. The key is put there by hand
# (the owner's: /etc/invz-<zone>-push/AuthKey.p8 and config.json, root:invz-<zone>-push 640); without it the socket doesn't
# start, and nothing can be sent. Nothing of another zone's, or of the old fork's live sender, is touched.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "as root" >&2; exit 1; }
cd "$(dirname "$0")"
# shellcheck source=fork/ultra/zone.sh
. ../ultra/zone.sh
PUSH="$ZONE_USER-push" ETC="/etc/$ZONE_USER-push"
getent group "$ZONE_USER" >/dev/null || { echo "no group $ZONE_USER: fork/ultra/setup.sh first" >&2; exit 1; }
id "$PUSH" >/dev/null 2>&1 || useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin --user-group --comment "Invincible push sender, zone $INVAPP_ZONE" "$PUSH"
[ "$(id -Gn "$PUSH")" = "$PUSH" ] || { echo "$PUSH is in another group: $(id -Gn "$PUSH")" >&2; exit 1; }
[ "$(getent group "$PUSH" | cut -d: -f4)" = "" ] || { echo "somebody else is in the group $PUSH" >&2; exit 1; }
# Whoever else is in the zone's group could write to the socket.
[ "$(getent group "$ZONE_USER" | cut -d: -f4)" = "" ] || { echo "somebody else is in the group $ZONE_USER" >&2; exit 1; }

zone() { sed -e "s#@ZONE@#$INVAPP_ZONE#g" "$1"; }
install -d -o root -g "$PUSH" -m 750 "$ETC"
install -d -o root -g root -m 755 "$ZONE_BASE/push"
install -o root -g root -m 644 sender.ts check.ts "$ZONE_BASE/push/"
zone invz-push-egress.nft > "$ETC/.egress.nft" && chmod 644 "$ETC/.egress.nft" && mv "$ETC/.egress.nft" "$ETC/egress.nft"
nft -c -f "$ETC/egress.nft"
for unit in invz-push.service:push.service invz-push.socket:push.socket invz-push-egress.service:push-egress.service; do
  zone "${unit%%:*}" > "/etc/systemd/system/.$ZONE_USER-${unit#*:}" && mv "/etc/systemd/system/.$ZONE_USER-${unit#*:}" "/etc/systemd/system/$ZONE_USER-${unit#*:}"
done
for key in "$ETC/AuthKey.p8" "$ETC/config.json"; do
  [ ! -e "$key" ] || [ "$(stat -c '%U:%G %a' "$key")" = "root:$PUSH 640" ] || { echo "$key must be root:$PUSH 640" >&2; exit 1; }
done
systemctl daemon-reload
systemctl enable --quiet "$ZONE_USER-push-egress.service"
systemctl restart "$ZONE_USER-push-egress.service"
systemctl enable --quiet "$ZONE_USER-push.socket"
systemctl stop "$ZONE_USER-push.service"
if [ -e "$ETC/AuthKey.p8" ]; then
  systemctl restart "$ZONE_USER-push.socket"
  echo "on: /run/$ZONE_USER-push.sock ($(stat -c '%U:%G %a' "/run/$ZONE_USER-push.sock"))"
else
  systemctl stop "$ZONE_USER-push.socket"
  echo "ready, and off: no key in $ETC"
fi
