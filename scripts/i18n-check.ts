#!/usr/bin/env node
// English only, Randy's rule: validate the source catalog without translated catalogs.
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- A one-shot CI check; synchronous Node APIs keep it small.
// Fails when a committed GT catalog drifts from the source: `gt generate --check` would write a
// different en.json. Needs no GT credentials or network.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

const APPS = ["apps/web"];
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
    console.error(`${app}: English catalog is out of date\n${gt.stdout}${gt.stderr}`);
  }
}

if (failed) {
  console.error("\nRun `vp run i18n:generate` in apps/web to update en.json.");
  process.exitCode = 1;
} else {
  console.log(`English catalogs match the source in ${APPS.join(", ")}.`);
}
