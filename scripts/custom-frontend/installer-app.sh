#!/bin/bash
# Build a Finder installer. Bundle the exact helper and verification key alongside get.sh.
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
app="${1:?Pass a new .app path}"
[[ "$app" == *.app && ! -e "$app" ]] || exit 1
osacompile -o "$app" <<'APPLESCRIPT'
on run
  display dialog "Install Better T3 for T3 Code Nightly? This unofficial interface installs a background helper to keep it updated." buttons {"Cancel", "Install"} default button "Install" cancel button "Cancel" with title "Better T3"
  set folderPath to POSIX path of (path to resource "payload")
  try
    do shell script "T3CODE_SOURCE=" & quoted form of folderPath & " /bin/bash " & quoted form of (folderPath & "/scripts/custom-frontend/get.sh")
  on error reason
    display alert "Installation failed" message reason
    return
  end try
  set the clipboard to (POSIX path of (path to home folder)) & "Library/Application Support/T3 Code Custom Frontend/frontend"
  display dialog "In T3 Code Nightly, choose View → Use Custom Frontend…, press ⌘V, then choose Trust and Use." buttons {"Open Nightly"} default button 1 with title "Better T3"
  do shell script "open '/Applications/T3 Code (Nightly).app'"
end run
APPLESCRIPT
cd "$root"
payload="$app/Contents/Resources/payload"
for file in scripts/custom-frontend/{get.sh,release-key.pub,uninstall.sh} apps/web/scripts/custom-frontend/{frontendDownload,frontendRelease,frontendSwitch,service}.ts apps/web/vite/githubContributionsData.ts; do
  mkdir -p "$payload/$(dirname "$file")"
  cp "$file" "$payload/$file"
done
codesign --force --sign "${DEVELOPER_ID:--}" --options runtime "$app"
codesign --verify --strict "$app"
