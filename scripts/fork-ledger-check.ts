#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- A one-shot maintenance command; synchronous Node APIs keep it small.
// Fails when a file this fork changed against upstream T3 Code is not listed in FORK.md.
// Usage: node scripts/fork-ledger-check.ts
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { forkChangedFiles } from "./sync-upstream.ts";

const UPSTREAM_URL = "https://github.com/pingdotgg/t3code";

export function parseLedger(md: string): { area: string; globs: string[] }[] {
  return md
    .split(/^## /m)
    .slice(1)
    .map((section) => ({
      area: section.split(/\r?\n/, 1)[0]!.trim(),
      globs: [...section.matchAll(/^```[^\n]*\n([\s\S]*?)^```/gm)]
        .flatMap((fence) => fence[1]!.split(/\r?\n/))
        .map((line) => line.trim())
        .filter(Boolean),
    }));
}

export function uncovered(
  files: ReadonlyArray<string>,
  ledger: ReadonlyArray<{ globs: ReadonlyArray<string> }>,
): string[] {
  return files.filter(
    (file) =>
      !ledger.some(({ globs }) => globs.some((glob) => NodePath.posix.matchesGlob(file, glob))),
  );
}

function git(args: ReadonlyArray<string>, cwd: string) {
  return NodeChildProcess.spawnSync("git", args, { cwd, encoding: "utf8", stdio: "ignore" });
}

// A stale upstream/main makes the merge-base too old, so already-merged upstream files look like fork changes.
function fetchUpstream(root: string) {
  const hasRemote = git(["remote", "get-url", "upstream"], root).status === 0;
  const fetched = hasRemote
    ? git(["fetch", "--quiet", "upstream", "main"], root)
    : git(["fetch", "--quiet", UPSTREAM_URL, "main:refs/remotes/upstream/main"], root);
  if (fetched.status === 0) return;
  if (git(["rev-parse", "--verify", "upstream/main"], root).status !== 0) {
    throw new Error(`Could not fetch upstream T3 Code main from ${UPSTREAM_URL}.`);
  }
  console.warn("Could not fetch upstream main; checking against the last fetched copy.");
}

function main() {
  const root = NodePath.resolve(import.meta.dirname, "..");
  fetchUpstream(root);
  const ledger = parseLedger(NodeFS.readFileSync(NodePath.join(root, "FORK.md"), "utf8"));
  const missing = uncovered(forkChangedFiles(), ledger);
  if (missing.length > 0) {
    console.error(
      `FORK.md does not cover ${missing.length} fork-changed files. Add them to an area:\n  ${missing.join("\n  ")}`,
    );
    process.exit(1);
  }
  console.log("FORK.md covers every fork-changed file.");
}

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
