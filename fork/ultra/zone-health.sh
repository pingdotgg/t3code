#!/usr/bin/env bash
# zone-health.sh <zone> <port>: run as root every 5 minutes by invz-<zone>-health.timer. Exits 1, and its unit's OnFailure=
# tells the owner, when an enabled zone isn't serving or a table of its walls is gone while it runs; a missing table also
# stops the zone, failing closed: its agents would otherwise reach what the table kept from them. A disabled zone: exit 0.
# A zone's tunnel (the review zone's, fork/ultra/review/) has tables of its own: one gone while it runs stops the tunnel.
# Each look at an enabled zone also says, on stdout, what its microVM broker has going and where its agents stand: reports,
# never a problem.
set -uo pipefail
ZONE=${1:?zone} PORT=${2:?port}
UNIT=invz-$ZONE.service
TUNNEL=invz-$ZONE-tunnel.service
ETC=${INVZ_ETC:-/etc/invz-$ZONE}
# The release's own wait for an answer is 120 tries 0.25 s apart (fork/ultra/release.sh): this waits longer, so a slow but
# healthy start never alerts (zone-health.test.ts holds the two together).
TRIES=12 INTERVAL=5
[ "$(systemctl is-enabled "$UNIT" 2>/dev/null)" = enabled ] || exit 0
# A release in progress holds the zone's lock exclusively, for minutes while it builds, and judges the zone's serving
# itself: then this looks at the walls alone. A backup holds it shared, as this does, and changes nothing a look sees: this
# judges all. Holding the lock itself, no release starts between what this sees and what it does.
LOCK=${INVZ_LOCK:-/run/invz-$ZONE.lock}
# Root's alone (0600, an older file tightened): a lock another user could open, they could hold.
(umask 077 && : >> "$LOCK") && chmod 600 "$LOCK"
exec 9> "$LOCK"
release=no
flock -s -n 9 || release=yes
problems=()
# A restart takes seconds: a zone that isn't active is looked at again before it counts.
for wait in 0 10 20; do
  sleep "$wait"
  state=$(systemctl is-active "$UNIT" 2>/dev/null)
  [ "$state" = active ] && break
done
gone() {
  local missing=()
  for table in "invz_$ZONE" "invz_${ZONE}_lo"; do
    nft list table inet "$table" > /dev/null 2>&1 || missing+=("$table")
  done
  # The rule that lets its connections to its metering proxy land on that proxy's unit alone (fork/ultra/review/).
  if [ -e "$ETC/meter-lo.nft" ]; then
    nft list table inet "invz_${ZONE}_meter" > /dev/null 2>&1 || missing+=("invz_${ZONE}_meter")
  fi
  printf '%s\n' "${missing[@]}"
}
if [ "$state" = active ]; then
  missing=$(gone)
  # Seen again just before stopping: a table being reloaded is there a moment later.
  [ -z "$missing" ] || { sleep 2; missing=$(gone); }
  if [ -n "$missing" ]; then
    while read -r table; do problems+=("table inet $table is gone"); done <<< "$missing"
    systemctl stop "$UNIT" && problems+=("stopped $UNIT (fail closed)")
  elif [ "$release" = no ]; then
    code=000
    for _ in $(seq 1 "$TRIES"); do
      code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "http://127.0.0.1:$PORT/.well-known/t3/environment" || true)
      [ "$code" = 200 ] && break
      sleep "$INTERVAL"
    done
    [ "$code" = 200 ] || problems+=("http://127.0.0.1:$PORT/ answered $code for $((TRIES * INTERVAL)) s")
  fi
elif [ "$release" = no ]; then
  problems+=("$UNIT is $state")
fi
# The zone's tunnel, where it has one (its rule in $ETC), behind its egress table and the zone's rule for what it carries in.
tunnel_gone() {
  local table
  for table in "invz_${ZONE}_tunnel" "invz_${ZONE}_tunnel_lo"; do
    nft list table inet "$table" > /dev/null 2>&1 || echo "$table"
  done
}
if [ -e "$ETC/tunnel.nft" ] && [ "$(systemctl is-active "$TUNNEL" 2> /dev/null)" = active ]; then
  missing=$(tunnel_gone)
  [ -z "$missing" ] || { sleep 2; missing=$(tunnel_gone); }
  if [ -n "$missing" ]; then
    while read -r table; do problems+=("table inet $table is gone"); done <<< "$missing"
    systemctl stop "$TUNNEL" && problems+=("stopped $TUNNEL (fail closed)")
  fi
fi
# What the zone's microVM broker has going (fork/ultra/vm), on stdout and never a problem: its socket unit, the zone's VMs
# by Docker's label, and the pins under its state folder (vm.conf's, else its default) in the host's mount table.
vm_report() {
  local conf=${INVZ_VM_CONF:-/etc/invz-$ZONE/vm.conf} mounts=${INVZ_MOUNTINFO:-/proc/1/mountinfo}
  local folder socket active ids running='?' all='?' pins
  # As the broker reads it: the value stripped (trailing spaces, a CR too), the last setting the one that counts.
  folder=$(sed -n '/^[[:space:]]*state[[:space:]]*=/{s/^[^=]*=[[:space:]]*//;s/[[:space:]]*$//;p;}' "$conf" \
    2> /dev/null | tail -1)
  folder=${folder:-/run/invz-vm/$ZONE}
  socket=$(systemctl is-enabled "invz-$ZONE-vm.socket" 2> /dev/null)
  active=$(systemctl is-active "invz-$ZONE-vm.socket" 2> /dev/null)
  # Docker's answer within 10 s or none: a daemon that hangs is reported, never left to time the unit out into an alert.
  ids=$(timeout 10 docker ps -q --filter "label=invz.zone=$ZONE" 2> /dev/null) && running=$(grep -c . <<< "$ids")
  ids=$(timeout 10 docker ps -aq --filter "label=invz.zone=$ZONE" 2> /dev/null) && all=$(grep -c . <<< "$ids")
  pins=$(awk -v under="$folder/" 'index($5, under) == 1' "$mounts" 2> /dev/null | wc -l | tr -d ' ')
  printf 'zone %s: VMs: socket %s (%s); %s running, %s in all; %s pins\n' \
    "$ZONE" "${socket:-not installed}" "${active:-inactive}" "$running" "$all" "$pins"
}
vm_report
# Where the zone's agents stand (fork/ultra/agents-update.mjs): each one's last status line in its updater's journal, the
# version its command answers with and its proof, unproven ones with why. On stdout and never a problem; only lines of that
# form are read, whatever else the journal holds.
agents_report() {
  local said
  said=$(timeout 10 journalctl -q -u "invz-$ZONE-agents.service" -o cat --no-pager -n 400 2> /dev/null \
    | LC_ALL=C grep -E '^(claude|opencode): on [^,]{1,40}, [[:print:]]{1,160}$' \
    | awk -F ': on ' '{ last[$1] = $1 " on " $2 } END { for (name in last) print last[name] }' \
    | LC_ALL=C sort \
    | awk '{ printf "%s%s", (NR > 1 ? "; " : ""), $0 }')
  printf 'zone %s: agents: %s\n' "$ZONE" "${said:-no word from their updater}"
}
agents_report
# The zone's host repositories, where its routed projects' checkpoints live (fork/adr/0006): how many, and their objects'
# size in all and each one's, largest first, in MiB. On stdout, never a name and never a problem. Only names a host
# repository has are read, by the zone's user, so a link of theirs leads du nowhere they couldn't read; within 30 s, on one
# filesystem.
repos_report() {
  local repos=${INVZ_REPOS:-/home/invz-$ZONE/.invz/repos} folder found=() sizes said
  for folder in "$repos"/*.git; do
    [[ ${folder##*/} =~ ^[0-9a-f]{64}\.git$ && -d $folder ]] && found+=("$folder/objects")
  done
  if [ ${#found[@]} -eq 0 ]; then
    said=none
  elif sizes=$(cd / && timeout 30 runuser -u "invz-$ZONE" -- env -i PATH=/usr/bin:/bin LC_ALL=C \
    du -skx "${found[@]}" 2> /dev/null); then
    said=$(cut -f1 <<< "$sizes" | LC_ALL=C sort -rn | awk -v found="${#found[@]}" '
      function mib(kib) { return int(kib / 1024 + 0.5) }
      { kib[NR] = $1; total += $1 }
      END {
        line = found ", " mib(total) " MiB in all; largest first"
        for (n = 1; n <= NR && n <= 10; n++) line = line (n == 1 ? " " : ", ") mib(kib[n])
        printf "%s MiB%s\n", line, (NR > 10 ? ", and " NR - 10 " more" : "")
      }')
  else
    said="${#found[@]}, their size unknown"
  fi
  printf 'zone %s: host repositories: %s\n' "$ZONE" "$said"
}
repos_report
[ ${#problems[@]} -eq 0 ] && exit 0
for problem in "${problems[@]}"; do printf 'zone %s: %s\n' "$ZONE" "$problem" >&2; done
exit 1
