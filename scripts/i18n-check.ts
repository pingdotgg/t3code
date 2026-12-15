#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- A one-shot CI check; synchronous Node APIs keep it small.
// Check GT source and key parity in each app and English seeds in web, offline.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

import { untranslatedWebMessages } from "./i18n-untranslated.ts";

const APPS = ["apps/web", "apps/mobile", "apps/desktop"];
const root = NodePath.resolve(import.meta.dirname, "..");
let failed = false;

for (const app of APPS) {
  // The gt CLI runs through Node because the `.bin/gt` shim is a shell script Windows cannot spawn.
  const gt = NodeChildProcess.spawnSync(
    process.execPath,
    ["node_modules/gt/bin/main.js", "generate", "--check"],
    { cwd: NodePath.join(root, app), encoding: "utf8" },
  );
  if (gt.status !== 0) {
    failed = true;
    console.error(`${app}: catalogs are out of date\n${gt.stdout}${gt.stderr}`);
  }
}

// TruCode ships English only: untranslated keys fall back to English, so they warn, not fail.
const untranslated = await untranslatedWebMessages();
if (untranslated.length > 0) {
  console.warn(`apps/web: ${untranslated.length} message(s) show in English in other locales.`);
}

if (failed) {
  console.error(
    "\nRun `vp run i18n:generate` in the app. New keys stay in English; don't translate them.",
  );
  process.exitCode = 1;
} else {
  console.log(`i18n catalogs match the source in ${APPS.join(", ")}.`);
}
