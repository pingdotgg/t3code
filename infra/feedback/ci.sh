#!/usr/bin/env bash
set -euo pipefail
umask 077
url=https://s3-feedback.alexjamesgodfrey.workers.dev
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
token=$(curl --fail --silent --show-error -H "Authorization: Bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" \
  "$ACTIONS_ID_TOKEN_REQUEST_URL&audience=$url" | jq -er .value)
echo "::add-mask::$token"
invoke() {
  curl --fail --silent --show-error --max-time 30 \
    -H "Authorization: Bearer $token" -H 'Content-Type: application/json' \
    --data-binary "$2" "$url/ci/$1"
}
case "$1" in
  claim)
    if [ "${FEEDBACK_SMOKE:-false}" = true ]; then
      invoke smoke '{}' | jq -e '.accepted == true' > /dev/null
      echo "action=idle" >> "$GITHUB_OUTPUT"
      exit 0
    fi
    action=$(invoke claim '{}' | jq -er '.action | select(IN("verify","publish","idle"))')
    echo "action=$action" >> "$GITHUB_OUTPUT"
    ;;
  verify|publish)
    invoke input '{}' > "$work/input.json"
    test "$(jq -er .action "$work/input.json")" = "$1"
    bash infra/feedback/candidate.sh "$work/input.json" "$work" > "$work/details" 2>&1
    commit=$(jq -er .commit "$work/candidate.json")
    base=$(git rev-parse HEAD)
    if [ "$1" = verify ]; then
      invoke candidate "@$work/candidate.json" > /dev/null
      git -c core.hooksPath=/dev/null checkout --quiet --detach "$commit"
      test "$(git rev-parse HEAD)" = "$commit"
      echo "base=$base" >> "$GITHUB_OUTPUT"
    else
      test "$(git ls-remote origin refs/heads/main | cut -f1)" = "$base"
      git -c core.hooksPath=/dev/null push origin "$commit:refs/heads/main"
      test "$(git ls-remote origin refs/heads/main | cut -f1)" = "$commit"
    fi
    ;;
  finish)
    data=$(jq -n --arg run "$FEEDBACK_RUN" --arg outcome "$FEEDBACK_OUTCOME" \
      '{run:$run,success:($outcome=="success")}')
    invoke finish "$data"
    ;;
  *) exit 2 ;;
esac
