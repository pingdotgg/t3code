# zone.sh: sourced by the release scripts. A zone is one server of this fork on a machine, apart from every other: its own
# Linux user, folder, unit, port and egress rule. INVAPP_ZONE names it (lowercase letters and digits, 2-12) and INVAPP_PORT
# is its port; neither has a default, and neither may be the old fork's live server's (user invapp, unit invincible-app,
# port 7480): what these scripts put in place is a zone's alone.
case "${INVAPP_ZONE:-}" in
  "" | *[!a-z0-9]* | ? | ?????????????*) echo "INVAPP_ZONE: 2-12 lowercase letters and digits, the zone's name" >&2; exit 1 ;;
esac
case "${INVAPP_PORT:-}" in
  "" | *[!0-9]* | 0*) echo "INVAPP_PORT: the zone's port" >&2; exit 1 ;;
esac
[ "$INVAPP_PORT" -ge 1024 ] && [ "$INVAPP_PORT" -le 32767 ] || { echo "INVAPP_PORT: 1024-32767, below the ephemeral ports" >&2; exit 1; }
[ "$INVAPP_PORT" != 7480 ] || { echo "7480 is the old fork's live server's port" >&2; exit 1; }
ZONE_USER="invz-$INVAPP_ZONE"
ZONE_BASE="/opt/invz-$INVAPP_ZONE"
ZONE_UNIT="invz-$INVAPP_ZONE.service"
ZONE_ETC="/etc/invz-$INVAPP_ZONE"
ZONE_TABLE="invz_$INVAPP_ZONE"
