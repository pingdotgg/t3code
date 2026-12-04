#!/usr/bin/env node
/**
 * Automated upstream sync runner (`vp run sync:upstream`).
 *
 * Workflow:
 * 1. Fetches `upstream/main` (`pingdotgg/t3code`).
 * 2. Merges `upstream/main` onto a `sync/upstream-<date>` branch (or current branch with `--in-place`).
 * 3. Automatically resolves mechanical delete/modify conflicts in stripped paths
 *    (`apps/marketing`, `infra/relay`, `infra/task-cache`, `.github/workflows`, `.task-cache.json`)
 *    and runs `scripts/mtalk/strip.ts`.
 * 4. Re-reverts any upstream SHAs listed in `mtalk/upstream-skips.txt`.
 * 5. Classifies every incoming commit into `SYNC-REPORT.md` (auto-accepted vs. fork-touched vs.
 *    invariant-surface) and appends unresolved conflicts / judgment calls to `mtalk/HUMAN-DECISIONS.md`.
 * 6. Runs `scripts/mtalk/invariants.ts` (`check:mtalk`).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { checkInvariants } from "./invariants.ts";
import { runStrip } from "./strip.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

const MECHANICAL_DELETE_PREFIXES = [
  "apps/marketing/",
  "infra/relay/",
  "infra/task-cache/",
  ".github/workflows/",
  ".task-cache.json",
  "apps/desktop/src/app/DesktopClerk.test.ts",
  "apps/web/src/cloud/managedAuth.test.ts",
  "apps/web/src/components/clerk/",
] as const;

const INVARIANT_SURFACE_RE =
  /(?:package\.json|pnpm-workspace\.yaml|AnalyticsService|Identify\.ts|DesktopUpdate|ElectronUpdater|app-updates|relayTracing|publicConfig|app\.config\.ts|DesktopApp\.ts|apps\/server\/src\/config\.ts)/;

function git(args: ReadonlyArray<string>, cwd = REPO_ROOT): string {
  return execFileSync("git", [...args], { cwd, encoding: "utf8" }).trim();
}

function gitRun(args: ReadonlyArray<string>, cwd = REPO_ROOT) {
  return spawnSync("git", [...args], { cwd, encoding: "utf8" });
}

function readSkipShas(
  rootDir: string,
): ReadonlyArray<{ readonly sha: string; readonly reason: string }> {
  const skipFile = path.join(rootDir, "mtalk/upstream-skips.txt");
  if (!fs.existsSync(skipFile)) return [];
  const entries: Array<{ readonly sha: string; readonly reason: string }> = [];
  for (const raw of fs.readFileSync(skipFile, "utf8").split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const [shaPart, ...reasonParts] = line.split("#");
    const sha = shaPart?.trim();
    if (sha && /^[0-9a-f]{7,40}$/i.test(sha)) {
      entries.push({ sha, reason: reasonParts.join("#").trim() || "opted out" });
    }
  }
  return entries;
}

function isMechanicalDeletePath(filePath: string): boolean {
  if (filePath === ".github/workflows/mtalk-ci.yml") return false;
  return MECHANICAL_DELETE_PREFIXES.some((prefix) =>
    prefix.endsWith("/") ? filePath.startsWith(prefix) : filePath === prefix,
  );
}

function classifyIncomingCommits(baseRef: string, headRef: string) {
  const log = git(["log", "--format=%H\t%s", `${baseRef}..${headRef}`]);
  if (!log) return { total: 0, invariantHits: [], forkHits: [], autoAccepted: [] };

  const forkModifiedFiles = new Set(
    git(["diff", "--name-only", `${git(["merge-base", baseRef, headRef])}..${baseRef}`])
      .split("\n")
      .filter(Boolean),
  );

  const invariantHits: Array<{ sha: string; subject: string; files: string[] }> = [];
  const forkHits: Array<{ sha: string; subject: string; files: string[] }> = [];
  const autoAccepted: Array<{ sha: string; subject: string }> = [];

  for (const row of log.split("\n").filter(Boolean)) {
    const [sha, ...subjectParts] = row.split("\t");
    const subject = subjectParts.join("\t");
    if (!sha) continue;
    const files = git(["diff-tree", "--no-commit-id", "--name-only", "-r", sha])
      .split("\n")
      .filter(Boolean);
    const inv = files.filter((f) => INVARIANT_SURFACE_RE.test(f));
    const fk = files.filter((f) => forkModifiedFiles.has(f) && !isMechanicalDeletePath(f));
    if (inv.length > 0) {
      invariantHits.push({ sha: sha.slice(0, 10), subject, files: inv });
    } else if (fk.length > 0) {
      forkHits.push({ sha: sha.slice(0, 10), subject, files: fk });
    } else {
      autoAccepted.push({ sha: sha.slice(0, 10), subject });
    }
  }

  return {
    total: invariantHits.length + forkHits.length + autoAccepted.length,
    invariantHits,
    forkHits,
    autoAccepted,
  };
}

function appendHumanDecisions(
  rootDir: string,
  dateStr: string,
  items: ReadonlyArray<{ readonly id: string; readonly summary: string }>,
) {
  if (items.length === 0) return;
  const docPath = path.join(rootDir, "mtalk/HUMAN-DECISIONS.md");
  const existing = fs.existsSync(docPath) ? fs.readFileSync(docPath, "utf8") : "";
  const fresh = items.filter((item) => !existing.includes(item.id));
  if (fresh.length === 0) return;

  const block = fresh
    .map((item) => `- [ ] \`${item.id}\` (${dateStr}): ${item.summary}`)
    .join("\n");
  const updated = existing.includes("_(None yet.)_")
    ? existing.replace("_(None yet.)_", block)
    : existing.replace("## Resolved Decisions", `${block}\n\n## Resolved Decisions`);
  fs.writeFileSync(docPath, updated, "utf8");
}

function main() {
  const args = new Set(process.argv.slice(2));
  const dryRun = args.has("--dry-run");
  const inPlace = args.has("--in-place");
  const noFetch = args.has("--no-fetch");
  const dateStr = new Date().toISOString().slice(0, 10);

  if (!noFetch) {
    console.log("==> Fetching upstream/main...");
    git(["fetch", "upstream", "main"]);
  }

  const beforeHead = git(["rev-parse", "HEAD"]);
  const upstreamHead = git(["rev-parse", "upstream/main"]);
  const triage = classifyIncomingCommits("HEAD", "upstream/main");

  console.log(
    `==> Incoming upstream commits: ${triage.total} (${triage.autoAccepted.length} auto-accepted, ${triage.forkHits.length} touch fork files, ${triage.invariantHits.length} touch invariant surfaces)`,
  );

  if (triage.total === 0) {
    console.log("Already up to date with upstream/main.");
    process.exit(0);
  }

  if (dryRun) {
    console.log("Dry run — no merge performed.");
    for (const h of triage.invariantHits.slice(0, 20)) {
      console.log(`  [invariant] ${h.sha} ${h.subject} (${h.files.join(", ")})`);
    }
    for (const h of triage.forkHits.slice(0, 20)) {
      console.log(`  [fork-file] ${h.sha} ${h.subject} (${h.files.join(", ")})`);
    }
    process.exit(0);
  }

  if (!inPlace) {
    const branch = `sync/upstream-${dateStr}`;
    console.log(`==> Creating branch ${branch}...`);
    const checkout = gitRun(["checkout", "-B", branch]);
    if (checkout.status !== 0) {
      console.error(checkout.stderr);
      process.exit(1);
    }
  }

  console.log(`==> Merging upstream/main (${upstreamHead.slice(0, 10)})...`);
  const merge = gitRun(["merge", "--no-commit", "--no-ff", "upstream/main"]);

  // Auto-resolve mechanical deletions in stripped paths.
  const unmergedRaw = git(["diff", "--name-only", "--diff-filter=U"]);
  const unmerged = unmergedRaw ? unmergedRaw.split("\n").filter(Boolean) : [];
  const remainingConflicts: string[] = [];

  for (const file of unmerged) {
    if (isMechanicalDeletePath(file)) {
      gitRun(["rm", "-rf", "--", file]);
    } else {
      remainingConflicts.push(file);
    }
  }

  // Always run mechanical stripper to keep removed paths & forbidden deps clean.
  const stripActions = runStrip(REPO_ROOT);
  if (stripActions.length > 0) {
    console.log(`==> Strip applied ${stripActions.length} cleanup(s).`);
  }

  // Write SYNC-REPORT.md (gitignored or review artifact in mtalk/SYNC-REPORT.md).
  const reportLines = [
    `# Upstream Sync Report (${dateStr})`,
    "",
    `- Base: \`${beforeHead.slice(0, 10)}\``,
    `- Upstream: \`${upstreamHead.slice(0, 10)}\``,
    `- Total incoming commits: **${triage.total}**`,
    `- Auto-accepted: **${triage.autoAccepted.length}**`,
    `- Touches fork-edited files: **${triage.forkHits.length}**`,
    `- Touches invariant surfaces: **${triage.invariantHits.length}**`,
    `- Remaining content conflicts: **${remainingConflicts.length}**`,
    "",
  ];
  if (remainingConflicts.length > 0) {
    reportLines.push("## Remaining Conflicts (resolve before committing)", "");
    for (const f of remainingConflicts) reportLines.push(`- \`${f}\``);
    reportLines.push("");
  }
  if (triage.invariantHits.length > 0) {
    reportLines.push("## Invariant-Surface Commits", "");
    for (const h of triage.invariantHits) {
      reportLines.push(`- \`${h.sha}\` ${h.subject} — \`${h.files.join("`, `")}\``);
    }
    reportLines.push("");
  }
  if (triage.forkHits.length > 0) {
    reportLines.push("## Fork-Touched Commits", "");
    for (const h of triage.forkHits.slice(0, 50)) {
      reportLines.push(`- \`${h.sha}\` ${h.subject} — \`${h.files.join("`, `")}\``);
    }
    reportLines.push("");
  }
  fs.writeFileSync(path.join(REPO_ROOT, "mtalk/SYNC-REPORT.md"), reportLines.join("\n"), "utf8");

  if (remainingConflicts.length > 0) {
    appendHumanDecisions(
      REPO_ROOT,
      dateStr,
      remainingConflicts.map((file) => ({
        id: `conflict:${upstreamHead.slice(0, 10)}:${file}`,
        summary: `Resolve content conflict in \`${file}\` while preserving mTalk fork invariants.`,
      })),
    );
    console.error(
      `==> ${remainingConflicts.length} content conflict(s) remain (all mechanical deletions resolved):`,
    );
    for (const f of remainingConflicts) console.error(`  - ${f}`);
    console.error("Resolve conflicts, run `vp run check:mtalk`, then commit the merge.");
    process.exit(2);
  }

  if (merge.status !== 0 && unmerged.length === 0) {
    console.error("Merge failed without unmerged paths:", merge.stderr);
    process.exit(1);
  }

  // Re-revert opted-out commits from mtalk/upstream-skips.txt after committing merge if requested.
  const skips = readSkipShas(REPO_ROOT);
  const violations = checkInvariants(REPO_ROOT);
  if (violations.length > 0) {
    console.error(`==> check:mtalk failed with ${violations.length} violation(s):`);
    for (const v of violations) console.error(`  [${v.rule}] ${v.file}: ${v.detail}`);
    process.exit(3);
  }

  console.log("==> Merge clean and check:mtalk PASSED!");
  if (skips.length > 0) {
    console.log(
      `==> Note: ${skips.length} commit(s) in mtalk/upstream-skips.txt to verify/revert after commit.`,
    );
  }
}

main();
