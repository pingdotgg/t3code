#!/usr/bin/env bash
# Makes a zone on the server's machine, as root, once and again after a change (fork/ultra/zone.sh names it). Copy fork/ultra/
# to a root-owned folder there, then: INVAPP_ZONE=<zone> INVAPP_PORT=<port> [INVAPP_PUBLIC_URL=https://<name>:<port>] bash setup.sh
# It makes: the zone's user (invz-<zone>, no sudo, no docker, a group of its own), its folder /opt/invz-<zone> with a Node
# checked by its sum, its egress rule and the unit that loads it, its loopback rule (loaded by the zone's own unit), the
# timer that keeps its agents on their newest builds (agents-update.mjs), /etc/invz-<zone>/public-url, and the zone's command
# (/usr/local/bin/invapp-<zone>, which runs as the zone's user whoever asks). The builders (invbuild, invrelease) are the
# machine's already. Nothing of another zone, or of the old fork's live server, is touched. The server's own unit comes with
# its first release (fork/release-ultra.sh).
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "as root" >&2; exit 1; }
HERE=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=fork/ultra/zone.sh
. "$HERE/zone.sh"
PUBLIC=${INVAPP_PUBLIC_URL:-}
case "$PUBLIC" in "" | https://* | http://*) ;; *) echo "not an address: $PUBLIC" >&2; exit 1;; esac
NODE=v26.14.0 SUM=9d71dc178e15eb59247e7acfc863b1ad501d0c8feffbec81ff775d43cfb0e8f1
for u in invbuild invrelease; do id "$u" > /dev/null 2>&1 || { echo "no $u: the machine's builders first" >&2; exit 1; }; done

id "$ZONE_USER" > /dev/null 2>&1 || useradd --create-home --shell /bin/bash --user-group --comment "Invincible zone $INVAPP_ZONE" "$ZONE_USER"
[ "$(id -Gn "$ZONE_USER")" = "$ZONE_USER" ] || { echo "$ZONE_USER is in another group: $(id -Gn "$ZONE_USER")" >&2; exit 1; }
chmod 700 "/home/$ZONE_USER"

install -d -m 755 "$ZONE_BASE" "$ZONE_BASE/releases" "$ZONE_ETC"
if [ ! -x "$ZONE_BASE/node-$NODE/bin/node" ]; then
  T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
  curl -fsS -o "$T/node.tar.xz" "https://nodejs.org/dist/$NODE/node-$NODE-linux-x64.tar.xz"
  echo "$SUM  $T/node.tar.xz" | sha256sum --check --quiet
  mkdir "$T/node"
  tar -xJf "$T/node.tar.xz" -C "$T/node" --strip-components=1 --no-same-owner
  mv -T "$T/node" "$ZONE_BASE/node-$NODE"
fi
chown -hR root:root "$ZONE_BASE/node-$NODE"; chmod -R go-w,u+rwX,go+rX "$ZONE_BASE/node-$NODE"
ln -sfnT "node-$NODE" "$ZONE_BASE/node"

umask 022
# The mark a zone's loopback connections carry is its own (from its uid), so one zone's rule never judges another's.
ZONE_UID=$(id -u "$ZONE_USER")
[ "$ZONE_UID" -ge 1000 ] || { echo "$ZONE_USER is uid $ZONE_UID: not a zone's" >&2; exit 1; }
# 0x7a and 24 bits of uid: a mark of 32 bits, one per zone.
[ "$ZONE_UID" -le 16777215 ] || { echo "$ZONE_USER is uid $ZONE_UID: more than a mark's 24 bits hold" >&2; exit 1; }
MARK=$(printf '0x7a%06x' "$ZONE_UID")
# Every nft rule of a zone loads through the guard: none may match root, a system account, nothing or a whole slice. A new
# rule file is checked before it takes the place of the one the zone's units load (one command a line: set -e). The loopback
# rule names the zone unit's cgroup, which is there only while it runs, so nft itself checks the egress rule alone.
install -m 755 "$HERE/nft-load.sh" /usr/local/sbin/invz-nft-load
for rules in egress loopback; do
  sed -e "s#@ZONE@#$INVAPP_ZONE#g" -e "s#@PORT@#$INVAPP_PORT#g" -e "s#@MARK@#$MARK#g" "$HERE/invz-$rules.nft" > "$ZONE_ETC/.$rules.nft"
  /usr/local/sbin/invz-nft-load --validate "$ZONE_ETC/.$rules.nft"
done
nft -c -f "$ZONE_ETC/.egress.nft"
for rules in egress loopback; do mv "$ZONE_ETC/.$rules.nft" "$ZONE_ETC/$rules.nft"; done
# A zone that runs takes its new rules now (each file is one transaction: the old table goes as the new one comes), not at
# its next start: the egress rule while its unit is up, the loopback rule while the zone's is (it names that unit's cgroup).
if systemctl is-active --quiet "invz-$INVAPP_ZONE-egress.service"; then /usr/local/sbin/invz-nft-load "$ZONE_ETC/egress.nft"; fi
if systemctl is-active --quiet "$ZONE_UNIT"; then /usr/local/sbin/invz-nft-load "$ZONE_ETC/loopback.nft"; fi
sed -e "s#@ZONE@#$INVAPP_ZONE#g" "$HERE/invz-egress.service" > "/etc/systemd/system/.invz-$INVAPP_ZONE-egress.service"
mv "/etc/systemd/system/.invz-$INVAPP_ZONE-egress.service" "/etc/systemd/system/invz-$INVAPP_ZONE-egress.service"
systemctl daemon-reload
systemctl enable --now "invz-$INVAPP_ZONE-egress.service"
nft list table inet "$ZONE_TABLE" > /dev/null
# The zone's agents kept on their newest builds, once its egress rule is in: its own copy of the updater (root's, in the
# zone's folder, so one zone's setup changes no other zone's), its unit and its timer.
install -m 644 "$HERE/agents-update.mjs" "$ZONE_BASE/agents-update.mjs"
for kind in service timer; do
  sed -e "s#@ZONE@#$INVAPP_ZONE#g" "$HERE/invz-agents.$kind" > "/etc/systemd/system/.invz-$INVAPP_ZONE-agents.$kind"
  mv "/etc/systemd/system/.invz-$INVAPP_ZONE-agents.$kind" "/etc/systemd/system/invz-$INVAPP_ZONE-agents.$kind"
done
systemctl daemon-reload
# The agents' timer runs, with the files just written; a pause is the zone's own file ($ZONE_ETC/agents-paused), which
# every run honours and setup leaves alone.
systemctl enable "invz-$INVAPP_ZONE-agents.timer"
systemctl restart "invz-$INVAPP_ZONE-agents.timer"
[ -z "$PUBLIC" ] || printf '%s\n' "$PUBLIC" > "$ZONE_ETC/public-url"

cat > "/usr/local/bin/.invapp-$INVAPP_ZONE" <<CMD
#!/bin/sh
# Zone $INVAPP_ZONE's command, as its user whoever asks. Root's own file: nothing of the zone's runs as root.
BIN="$ZONE_BASE/node/bin/node $ZONE_BASE/current/apps/server/dist/bin.mjs"
INVAPP_PUBLIC_URL=\$(cat $ZONE_ETC/public-url 2>/dev/null)
[ "\$(id -un)" = $ZONE_USER ] && { export INVAPP_PUBLIC_URL; exec \$BIN "\$@"; }
[ "\$(id -u)" = 0 ] || { echo "invapp-$INVAPP_ZONE: as root or as $ZONE_USER" >&2; exit 1; }
cd / && exec runuser -u $ZONE_USER -- env -i HOME=/home/$ZONE_USER USER=$ZONE_USER LOGNAME=$ZONE_USER SHELL=/bin/bash LANG=C.UTF-8 TERM="\${TERM:-dumb}" NODE_DISABLE_COMPILE_CACHE=1 INVAPP_PUBLIC_URL="\$INVAPP_PUBLIC_URL" PATH=/usr/bin:/bin \$BIN "\$@"
CMD
chmod 755 "/usr/local/bin/.invapp-$INVAPP_ZONE"
mv "/usr/local/bin/.invapp-$INVAPP_ZONE" "/usr/local/bin/invapp-$INVAPP_ZONE"
echo "zone $INVAPP_ZONE ready: user $ZONE_USER ($(id -u "$ZONE_USER")), port $INVAPP_PORT, $("$ZONE_BASE/node/bin/node" -v); next: fork/release-ultra.sh"
