#!/usr/bin/env node

// Records the methods a signed-in release build runs at launch and while it opens a chat link.
// Prebuild with T3_ANDROID_BASELINE_PROFILE=0 and build with
// -Pandroid.enableMinifyInReleaseBuilds=false, so the rules use source names.
// Usage: vp run generate:android-baseline-profile <package> [<chat link>]

import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const LAUNCHES = 10;
const HOME_MS = 1_500;
const OPEN_MS = 2_000;
const output = NodePath.resolve(import.meta.dirname, "../plugins/android-baseline-prof.txt");

const [packageName, chatLink] = process.argv.slice(2);
if (!packageName) {
  console.error("Usage: vp run generate:android-baseline-profile <package> [<chat link>]");
  process.exit(1);
}

const adb = (...args: string[]) =>
  NodeChildProcess.execFileSync("adb", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const launcher = adb(
  "shell",
  "cmd",
  "package",
  "resolve-activity",
  "--brief",
  "-c",
  "android.intent.category.LAUNCHER",
  packageName,
)
  .trim()
  .split("\n")
  .at(-1)
  ?.trim();
if (!launcher?.includes("/")) throw new Error(`No launcher activity for ${packageName}`);

// dump-profiles flushes the running process's profile, so each launch only needs to reach the
// end of the journey.
const rules = new Set<string>();
for (let launch = 0; launch < LAUNCHES; launch++) {
  adb("shell", "am", "force-stop", packageName);
  adb("shell", "am", "start", "-W", "-n", launcher);
  await sleep(HOME_MS);
  if (chatLink) {
    adb(
      "shell",
      "am",
      "start",
      "-W",
      "-a",
      "android.intent.action.VIEW",
      "-d",
      chatLink,
      packageName,
    );
    await sleep(OPEN_MS);
  }
  const saved = adb(
    "shell",
    "cmd",
    "package",
    "dump-profiles",
    "--dump-classes-and-methods",
    packageName,
  );
  const file = saved.match(/Profile saved to '([^']+)'/)?.[1];
  if (!file) throw new Error(`dump-profiles failed: ${saved}`);
  for (const line of adb("shell", "cat", file).split("\n")) {
    const method = /^[HSP]*(L[^;]+;->.+)$/.exec(line.trim());
    const klass = /^(L[^;]+;)$/.exec(line.trim());
    // Android 14 and older compile only methods marked hot at install, so every recorded method is HSP.
    if (method) rules.add(`HSP${method[1]}`);
    else if (klass) rules.add(klass[1]!);
  }
}
adb("shell", "am", "force-stop", packageName);

const sorted = [...rules].toSorted();
NodeFS.writeFileSync(output, `${sorted.join("\n")}\n`);
const methods = sorted.filter((rule) => rule.includes("->")).length;
console.log(`Wrote ${sorted.length - methods} classes and ${methods} methods to ${output}`);
