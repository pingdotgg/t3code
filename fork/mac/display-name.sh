#!/usr/bin/env bash
# The name macOS shows the Mac app by (Finder, the Dock, the menu bar, ⌘-Tab, System Settings): Invincible Wrangler
# (fork/ids.ts DISPLAY_NAME), as the app's localized name. The bundle's file, CFBundleName, CFBundleDisplayName and program
# stay Invincible: Electron finds its helpers by the unlocalized CFBundleName, and macOS shows a localized name only while the
# bundle's file is still called what CFBundleDisplayName says. Run on the unsigned app, from electron-builder's afterPack
# (fork/mac/after-pack.cjs), so that fork/mac/sign.sh seals it with the rest.
# usage: display-name.sh <Invincible.app>
set -euo pipefail
NAME="Invincible Wrangler"
APP=${1:?app}
PLIST=$APP/Contents/Info.plist RES=$APP/Contents/Resources
own() { /usr/libexec/PlistBuddy -c "Print :$1" "$PLIST"; }
file=$(basename "$APP" .app)
[ "$(own CFBundleDisplayName)" = "$file" ] ||
  { echo "$PLIST: CFBundleDisplayName isn't $file, the bundle's name, so macOS would show that" >&2; exit 1; }
langs=("$RES"/*.lproj)
[ -d "${langs[0]}" ] || { mkdir "$RES/en.lproj"; langs=("$RES/en.lproj"); }
for lang in "${langs[@]}"; do
  [ ! -e "$lang/InfoPlist.strings" ] || { echo "$lang has an InfoPlist.strings of its own: put the name in it" >&2; exit 1; }
  printf '"CFBundleDisplayName" = "%s";\n"CFBundleName" = "%s";\n' "$NAME" "$NAME" > "$lang/InfoPlist.strings"
done
/usr/bin/plutil -replace LSHasLocalizedDisplayName -bool YES "$PLIST"
# As macOS reads the bundle: the localized names, then the bundle's own.
read=$(/usr/bin/osascript -l JavaScript - "$APP" << 'JS'
function run([app]) {
  ObjC.import("Foundation");
  const bundle = $.NSBundle.bundleWithPath(app);
  const of = (dictionary, key) => ObjC.unwrap(dictionary.objectForKey(key));
  return [bundle.localizedInfoDictionary, bundle.infoDictionary]
    .flatMap((dictionary) => ["CFBundleDisplayName", "CFBundleName"].map((key) => of(dictionary, key)))
    .join("|");
}
JS
)
[ "$read" = "$NAME|$NAME|$file|$file" ] || { echo "$APP reads as $read, not $NAME over $file" >&2; exit 1; }
echo "$APP: shown as $NAME, named $file"
