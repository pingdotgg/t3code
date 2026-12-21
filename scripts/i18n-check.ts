#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- A one-shot CI check; synchronous Node APIs keep it small.
// Check GT source and key parity in each app and English seeds in web, offline.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { untranslatedWebMessages } from "./i18n-untranslated.ts";

const APPS = ["apps/web", "apps/mobile", "apps/desktop"];
const root = NodePath.resolve(import.meta.dirname, "..");
let failed = false;
let drifted = false;

const gtCliExists = (cwd: string) =>
  Effect.runPromise(
    FileSystem.FileSystem.use((fs) =>
      fs.exists(NodePath.join(cwd, "node_modules/gt/bin/main.js")),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

for (const app of APPS) {
  const cwd = NodePath.join(root, app);
  if (!(await gtCliExists(cwd))) {
    failed = true;
    console.error(
      `${app}: GT CLI is missing. Install this app's dependencies before checking catalogs.`,
    );
    continue;
  }
  // The gt CLI runs through Node because the `.bin/gt` shim is a shell script Windows cannot spawn.
  const gt = NodeChildProcess.spawnSync(
    process.execPath,
    ["node_modules/gt/bin/main.js", "generate", "--check"],
    { cwd, encoding: "utf8" },
  );
  if (gt.status !== 0) {
    failed = true;
    if (gt.error || gt.signal) {
      console.error(`${app}: GT check did not complete: ${gt.error?.message ?? gt.signal}`);
      continue;
    }
    drifted = true;
    console.error(`${app}: catalog check failed\n${gt.stdout}${gt.stderr}`);
  }
}

// The Hub ships English only: untranslated keys fall back to English, so they warn, not fail.
const untranslated = await untranslatedWebMessages();
if (untranslated.length > 0) {
  console.warn(`apps/web: ${untranslated.length} message(s) show in English in other locales.`);
}

if (failed) {
  if (drifted) {
    console.error(
      "\nIf catalogs drifted, run `vp run i18n:generate` in the app. New keys stay in English; don't translate them.",
    );
  }
  process.exitCode = 1;
} else {
  console.log(`i18n catalogs match the source in ${APPS.join(", ")}.`);
}
