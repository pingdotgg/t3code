#!/bin/bash
# Puts the web app and the files machines download into site/, then deploys. Build the app first: vp run --filter @t3tools/web build
# Extra arguments go to Wrangler, such as --dry-run.
set -euo pipefail
cd "$(dirname "$0")/.."; repo=../..; mkdir -p site/cloud/agent
rsync -a --delete --exclude cloud --exclude fleet.html --exclude _headers "$repo/apps/web/dist/" site/
cp vm/* site/cloud/ && cp -r "$repo"/apps/server/scripts/dev-replay-agent.ts "$repo/apps/server/scripts/dev-replay" site/cloud/agent/
id=$(cat vm/* | sha1sum | cut -c1-12)
node -e 'const fs = require("node:fs"); fs.writeFileSync("site/cloud/manifest.json", JSON.stringify({ id: process.argv[1], files: fs.readdirSync("vm").filter((name) => name !== "install.sh") }))' "$id"
npx --yes wrangler@4 deploy --var "ADDON:$id" --var "BUILD:$(date +%s)" "$@"
