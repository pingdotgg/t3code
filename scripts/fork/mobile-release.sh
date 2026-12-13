#!/usr/bin/env zsh
# Ships the fork iPhone app after a desktop release: an over-the-air update to channel `fork`
# when native code matches the last shipped build, otherwise a local `eas build --local`
# (using zero EAS cloud build credits) on a Mac with full Xcode, then submitted to TestFlight.
set -euo pipefail
repo_root="$(git rev-parse --show-toplevel)"
sha="$(git rev-parse HEAD)"
cd "$repo_root/apps/mobile"
export APP_VARIANT=fork

# op read can hang and ignores SIGALRM, so a forked child is killed instead.
secret() {
  OP_LOAD_DESKTOP_APP_SETTINGS=false perl -e '$s=shift; $p=fork; if(!$p){exec @ARGV} $SIG{ALRM}=sub{kill 9,$p; exit 124}; alarm $s; waitpid $p,0; exit $?>>8' 30 op read "$1" </dev/null
}
eas() { npx --yes eas-cli@28.2.0 "$@" }
field() { node -e 'let s="";process.stdin.on("data",(d)=>(s+=d)).on("end",()=>console.log(eval(process.argv[1])(JSON.parse(s))??""))' "$1" }

export EXPO_TOKEN="$(secret 'op://Sol/Expo Access Token mimen1994/credential')"

fp_cache="$HOME/Library/Caches/t3code-fork-release/ios-fingerprint"
local_fp=$(eas fingerprint:generate --platform ios --json --non-interactive | field '(j) => j.hash')
store_fp=""
if [[ -s "$fp_cache" ]]; then
  store_fp="$(tr -d '[:space:]' < "$fp_cache")"
fi
if [[ -z "$store_fp" ]]; then
  store_fp=$(eas build:list --platform ios --build-profile fork --status finished --limit 1 --json --non-interactive | field '(j) => j[0]?.fingerprint?.hash')
fi

if [[ -n "$local_fp" && "$local_fp" == "$store_fp" ]]; then
  eas update --channel fork --platform ios --non-interactive --message "$(git log -1 --format=%s)"
  exit 0
fi

tmp_dir=$(mktemp -d)
trap 'rm -rf "$tmp_dir"' EXIT
ipa_path="$tmp_dir/t3code-fork.ipa"

if [[ -z "${FORK_MOBILE_BUILD_HOST:-}" ]] && xcodebuild -version >/dev/null 2>&1; then
  "$repo_root/scripts/fork/mobile-build-local.sh" "$ipa_path"
else
  build_host="${FORK_MOBILE_BUILD_HOST:-milads-m5}"
  remote_ipa="/Users/mimen/Library/Caches/t3code-fork-mobile-build/out-${sha}.ipa"
  ssh -o BatchMode=yes -o ConnectTimeout=10 "$build_host" true >/dev/null || {
    echo "mobile-release: cannot reach $build_host over SSH for local iOS build" >&2
    exit 1
  }
  # Pass EXPO_TOKEN over stdin rather than argv so it never appears in process listings.
  printf '%s\n' "$EXPO_TOKEN" | ssh -o BatchMode=yes "$build_host" \
    "zsh -l -c 'set -euo pipefail; IFS= read -r EXPO_TOKEN; export EXPO_TOKEN; cache=\$HOME/Library/Caches/t3code-fork-mobile-build; repo=\$cache/repo; mkdir -p \$cache; [[ -d \$repo/.git ]] || git clone -q git@github.com:mimen/t3code.git \$repo; git -C \$repo fetch -q origin ${sha} || git -C \$repo fetch -q origin; git -C \$repo checkout -q --detach --force ${sha}; git -C \$repo clean -fd; exec \$repo/scripts/fork/mobile-build-local.sh ${remote_ipa}'"
  scp -q -o BatchMode=yes "${build_host}:${remote_ipa}" "$ipa_path"
  ssh -o BatchMode=yes "$build_host" rm -f "$remote_ipa"
fi

secret 'op://AUF/AUF App Store Connect API Key/notesPlain' |
  sed -n '/-----BEGIN PRIVATE KEY-----/,/-----END PRIVATE KEY-----/p' >"$tmp_dir/AuthKey.p8"
# eas submit takes an App Store Connect key only from eas.json; this checkout is discarded.
ASC_KEY_PATH="$tmp_dir/AuthKey.p8" ASC_ISSUER="$(secret 'op://AUF/AUF App Store Connect API Key/Issuer ID')" node -e '
  const fs = require("fs");
  const j = JSON.parse(fs.readFileSync("eas.json", "utf8"));
  Object.assign(j.submit.fork.ios, {
    ascApiKeyPath: process.env.ASC_KEY_PATH,
    ascApiKeyId: "5VG478JB32",
    ascApiKeyIssuerId: process.env.ASC_ISSUER,
  });
  fs.writeFileSync("eas.json", JSON.stringify(j, null, 2));
'
eas submit --platform ios --profile fork --path "$ipa_path" --non-interactive --no-wait
git checkout -- eas.json

if [[ -n "$local_fp" ]]; then
  mkdir -p "$(dirname "$fp_cache")"
  printf '%s\n' "$local_fp" >"$fp_cache"
fi
