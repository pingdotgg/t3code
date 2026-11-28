#!/usr/bin/env node
// Reorders GT catalogs to upstream's key order (fork-only keys last) so catalogs diff only by fork keys.
// `gt generate` orders keys by source scan order, which fork files shift. Run after it:
//   node scripts/fork/i18n-upstream-order.mjs [upstream-ref]   (default upstream/main)
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

const ref = process.argv[2] ?? "upstream/main";
for (const path of NodeFS.globSync("apps/*/src/i18n/translations/*.json")) {
  let upstreamText;
  try {
    upstreamText = NodeChildProcess.execFileSync("git", ["show", `${ref}:${path}`], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    continue;
  }
  // Read key order from the text: upstream catalogs can repeat a key, and JSON.parse keeps the last spot.
  const upstreamKeys = new Set(Array.from(upstreamText.matchAll(/^ {2}"([^"]+)":/gm), (m) => m[1]));
  const current = JSON.parse(NodeFS.readFileSync(path, "utf8"));
  const ordered = {};
  for (const key of upstreamKeys) if (key in current) ordered[key] = current[key];
  for (const key of Object.keys(current)) if (!(key in ordered)) ordered[key] = current[key];
  NodeFS.writeFileSync(path, `${JSON.stringify(ordered, null, 2)}\n`);
}
