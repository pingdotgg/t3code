#!/usr/bin/env zsh
# Ships the fork iPhone app after a desktop release: an over-the-air update to channel `fork`
# when native code matches the last store build, otherwise a new EAS build sent to TestFlight.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)/apps/mobile"
export APP_VARIANT=fork

# op read can hang and ignores SIGALRM, so a forked child is killed instead.
secret() {
  OP_LOAD_DESKTOP_APP_SETTINGS=false perl -e '$s=shift; $p=fork; if(!$p){exec @ARGV} $SIG{ALRM}=sub{kill 9,$p; exit 124}; alarm $s; waitpid $p,0; exit $?>>8' 30 op read "$1" </dev/null
}
eas() { npx --yes eas-cli@28.2.0 "$@" }
field() { node -e 'let s="";process.stdin.on("data",(d)=>(s+=d)).on("end",()=>console.log(eval(process.argv[1])(JSON.parse(s))??""))' "$1" }

export EXPO_TOKEN="$(secret 'op://Sol/Expo Access Token mimen1994/credential')"

local_fp=$(eas fingerprint:generate --platform ios --json --non-interactive | field '(j) => j.hash')
store_fp=$(eas build:list --platform ios --build-profile fork --status finished --limit 1 --json --non-interactive | field '(j) => j[0]?.fingerprint?.hash')

if [[ -n "$local_fp" && "$local_fp" == "$store_fp" ]]; then
  eas update --channel fork --platform ios --non-interactive --message "$(git log -1 --format=%s)"
  exit 0
fi

build_id=$(eas build --platform ios --profile fork --non-interactive --wait --json | field '(j) => j[0].id')

key_dir=$(mktemp -d)
trap 'rm -rf "$key_dir"' EXIT
secret 'op://AUF/AUF App Store Connect API Key/notesPlain' |
  sed -n '/-----BEGIN PRIVATE KEY-----/,/-----END PRIVATE KEY-----/p' >"$key_dir/AuthKey.p8"
# eas submit takes an App Store Connect key only from eas.json; this checkout is discarded.
ASC_KEY_PATH="$key_dir/AuthKey.p8" ASC_ISSUER="$(secret 'op://AUF/AUF App Store Connect API Key/Issuer ID')" node -e '
  const fs = require("fs");
  const j = JSON.parse(fs.readFileSync("eas.json", "utf8"));
  Object.assign(j.submit.fork.ios, {
    ascApiKeyPath: process.env.ASC_KEY_PATH,
    ascApiKeyId: "5VG478JB32",
    ascApiKeyIssuerId: process.env.ASC_ISSUER,
  });
  fs.writeFileSync("eas.json", JSON.stringify(j, null, 2));
'
eas submit --platform ios --profile fork --id "$build_id" --non-interactive --no-wait
git checkout -- eas.json
