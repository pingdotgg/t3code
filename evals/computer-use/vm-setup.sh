#!/bin/bash
# Prepares a throwaway macOS VM for the bench. Run on the host:
#   evals/computer-use/vm-setup.sh lume@<vm-ip> path/to/T3-Code-<version>-arm64.dmg
# The VM must have SIP disabled (Cua's prebuilt Lume images do) so TCC grants can be written
# directly instead of clicked through. Never run this against a real Mac.
set -euo pipefail
target=$1
dmg=$2
password=${VM_PASSWORD:-lume}

scp -q "$dmg" "$target:/tmp/t3.dmg"
ssh -o BatchMode=yes "$target" "PASSWORD='$password' bash -s" <<'EOF'
set -euo pipefail
sudo_() { echo "$PASSWORD" | sudo -S -p "" "$@"; }
[ "$(csrutil status | grep -c disabled)" = 1 ] || { echo "SIP is on; this is not a bench VM." >&2; exit 1; }

app="/Applications/T3 Code (Beta).app"
volume=$(hdiutil attach -nobrowse -noverify /tmp/t3.dmg | tail -1 | cut -f3)
sudo_ rm -rf "$app"
sudo_ cp -R "$volume/T3 Code (Beta).app" /Applications/
hdiutil detach -quiet "$volume"
rm /tmp/t3.dmg
driver="$app/Contents/Resources/cua-driver"

# The driver and the SSH session that runs setup and checks get what T3 Code would hold on a
# real Mac, plus Automation and data access so checks can read Notes, Reminders and Contacts.
now=$(date +%s)
system_db="/Library/Application Support/com.apple.TCC/TCC.db"
user_db="$HOME/Library/Application Support/com.apple.TCC/TCC.db"
grant() {
  sudo_ sqlite3 "$1" "insert or replace into access (service,client,client_type,auth_value,auth_reason,auth_version,indirect_object_identifier_type,indirect_object_identifier,flags,last_modified) values ('$2','$3',$4,2,3,1,0,'${5:-UNUSED}',0,$now);"
}
ssh_client=/usr/libexec/sshd-keygen-wrapper
for service in kTCCServiceAccessibility kTCCServiceScreenCapture kTCCServicePostEvent kTCCServiceListenEvent; do
  grant "$system_db" $service com.t3tools.t3code 0
  grant "$system_db" $service "$driver" 1
  grant "$system_db" $service $ssh_client 1
done
for service in kTCCServiceReminders kTCCServiceAddressBook kTCCServiceCalendar; do
  grant "$user_db" $service $ssh_client 1
done
for app_id in com.apple.Notes com.apple.iCal com.apple.reminders com.apple.AddressBook com.apple.systemevents com.apple.finder com.apple.Calculator com.apple.TextEdit com.apple.systempreferences; do
  grant "$user_db" kTCCServiceAppleEvents $ssh_client 1 $app_id
done
sudo_ killall tccd || true

# Same flags T3 Code passes, so the runner finds it the way it finds the app's own driver. It
# starts in the login session, as under the app: started from SSH it has no window server, so it
# skips its main loop and undoes apps' self-activations late.
"$driver" stop --socket /tmp/cub-driver.sock >/dev/null 2>&1 || true
"$driver" telemetry disable >/dev/null
sudo_ launchctl asuser "$(id -u)" sudo -u "$(id -un)" /bin/bash -c "nohup '$driver' serve --embedded \
  --no-permissions-gate --socket /tmp/cub-driver.sock --host-bundle-id com.t3tools.t3code \
  --permission-mode standard >/tmp/cub-driver.log 2>&1 </dev/null &"
for _ in $(seq 1 20); do [ -S /tmp/cub-driver.sock ] && break; sleep 0.5; done
"$driver" call --socket /tmp/cub-driver.sock check_permissions '{}' | grep -E '"(accessibility|screen_recording)"'
EOF
