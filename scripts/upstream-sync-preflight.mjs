#!/usr/bin/env node
/**
 * Read-only preflight check for automated LieuGroup/t3code upstream syncs.
 * Summarizes incoming upstream/main commits, checks for an existing sync PR,
 * and runs a dry-run git merge-tree to classify conflicts before any agent worktree is created.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

const args = new Set(process.argv.slice(2));
const jsonOutput = args.has("--json");
const skipFetch = args.has("--no-fetch");

function run(cmd, cmdArgs, options = {}) {
  try {
    return {
      ok: true,
      stdout: NodeChildProcess.execFileSync(cmd, cmdArgs, {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        ...options,
      }).trim(),
    };
  } catch (error) {
    return {
      ok: false,
      stdout: typeof error?.stdout === "string" ? error.stdout.trim() : "",
      stderr: typeof error?.stderr === "string" ? error.stderr.trim() : String(error),
    };
  }
}

if (!skipFetch) {
  const fetched = run("git", ["fetch", "upstream", "main"]);
  if (!fetched.ok) {
    console.error(`Failed to fetch upstream/main: ${fetched.stderr}`);
    process.exit(1);
  }
}

const baseRef = run("git", ["rev-parse", "--verify", "origin/main"]).ok ? "origin/main" : "HEAD";
const baseSha = run("git", ["rev-parse", "--short", baseRef]).stdout;
const upstreamSha = run("git", ["rev-parse", "--short", "upstream/main"]).stdout;
const commitCount = Number(
  run("git", ["rev-list", "--count", `${baseRef}..upstream/main`]).stdout || "0",
);

// Check whether an open sync PR already exists on GitHub (best-effort if gh is configured).
let openSyncPrs = [];
const ghCheck = run("gh", [
  "pr",
  "list",
  "--state",
  "open",
  "--search",
  "head:sync/upstream-",
  "--json",
  "number,title,url,headRefName,isDraft",
]);
if (ghCheck.ok && ghCheck.stdout) {
  try {
    openSyncPrs = JSON.parse(ghCheck.stdout);
  } catch {
    openSyncPrs = [];
  }
}

const HIGH_RISK_FILES = new Set([
  "apps/server/src/orchestration-v2/ThreadManagementService.ts",
  "apps/server/src/orchestration-v2/ProviderSessionManager.ts",
  "apps/server/src/orchestration-v2/Orchestrator.ts",
  "apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts",
  "apps/web/src/components/chat/MessagesTimeline.tsx",
]);

const conflicts = {
  i18nCatalogs: [],
  workflows: [],
  lockfile: [],
  highRiskHooks: [],
  lilbotHooks: [],
  other: [],
};

if (commitCount > 0) {
  const mergeTree = run("git", [
    "merge-tree",
    "--write-tree",
    "--name-only",
    baseRef,
    "upstream/main",
  ]);
  const lines = mergeTree.stdout.split("\n");
  const blankIdx = lines.indexOf("");
  const conflictedFiles =
    blankIdx > 1 ? lines.slice(1, blankIdx).filter((line) => line.length > 0) : [];

  for (const file of conflictedFiles) {
    if (/^apps\/(web|mobile)\/src\/i18n\/translations\/.*\.json$/.test(file)) {
      conflicts.i18nCatalogs.push(file);
    } else if (file.startsWith(".github/workflows/")) {
      conflicts.workflows.push(file);
    } else if (file === "pnpm-lock.yaml") {
      conflicts.lockfile.push(file);
    } else if (HIGH_RISK_FILES.has(file)) {
      conflicts.highRiskHooks.push(file);
    } else if (
      NodeFS.existsSync(file) &&
      NodeFS.readFileSync(file, "utf8").includes("LILBOT-HOOK")
    ) {
      conflicts.lilbotHooks.push(file);
    } else {
      conflicts.other.push(file);
    }
  }
}

const totalConflicts =
  conflicts.i18nCatalogs.length +
  conflicts.workflows.length +
  conflicts.lockfile.length +
  conflicts.highRiskHooks.length +
  conflicts.lilbotHooks.length +
  conflicts.other.length;

const autoMergeEligible =
  commitCount > 0 &&
  openSyncPrs.length === 0 &&
  conflicts.highRiskHooks.length === 0 &&
  conflicts.lilbotHooks.length <= 5 &&
  conflicts.other.length <= 5;

const summary = {
  baseRef,
  baseSha,
  upstreamSha,
  commitCount,
  openSyncPrs,
  totalConflicts,
  conflicts,
  autoMergeEligible,
  status:
    commitCount === 0
      ? "up_to_date"
      : openSyncPrs.length > 0
        ? "sync_pr_already_open"
        : "sync_needed",
};

if (jsonOutput) {
  console.log(JSON.stringify(summary, null, 2));
} else {
  console.log(`Base: ${baseRef} (${baseSha}) -> upstream/main (${upstreamSha})`);
  console.log(`Incoming commits: ${commitCount}`);
  if (openSyncPrs.length > 0) {
    console.log(`Open sync PRs: ${openSyncPrs.map((pr) => `#${pr.number} ${pr.url}`).join(", ")}`);
  }
  console.log(
    `Dry-run conflicts: ${totalConflicts} (high-risk=${conflicts.highRiskHooks.length}, hooks=${conflicts.lilbotHooks.length}, other=${conflicts.other.length}, i18n=${conflicts.i18nCatalogs.length}, workflows=${conflicts.workflows.length}, lockfile=${conflicts.lockfile.length})`,
  );
  console.log(
    `Policy recommendation: ${summary.status !== "sync_needed" ? summary.status : autoMergeEligible ? "auto_merge_candidate" : "draft_pr_recommended"}`,
  );
}

process.exit(summary.status === "sync_needed" ? 0 : 2);
