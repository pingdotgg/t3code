// Daily upstream sync; fork/README.md has the policy, usage and environment.
// Exits 1 when the rebase stops or any step fails, so the timer's failure alert fires.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const RELEASE_TAG = /^v\d+\.\d+\.\d+(-nightly\.\d+\.\d+)?$/;
const UPSTREAM_REPO = "pingdotgg/t3code";
const DAY_MS = 24 * 60 * 60 * 1000;

export interface SeenTag {
  readonly sha: string;
  readonly firstSeen: string;
}
export type SeenTags = Readonly<Record<string, SeenTag>>;

export interface TagInfo {
  readonly tag: string;
  readonly sha: string;
  readonly commitTime: number;
}

/** Adds tags not seen before, and restarts the wait for a tag that now points elsewhere. */
export function recordSeen(seen: SeenTags, tags: ReadonlyArray<TagInfo>, now: Date): SeenTags {
  const next: Record<string, SeenTag> = { ...seen };
  for (const { tag, sha } of tags) {
    if (next[tag]?.sha !== sha) next[tag] = { sha, firstSeen: now.toISOString() };
  }
  return next;
}

/**
 * The newest tag that has waited long enough and descends from the current base,
 * or null when main is already on the newest due tag.
 */
export function pickBase(input: {
  readonly seen: SeenTags;
  readonly tags: ReadonlyArray<TagInfo>;
  readonly base: string;
  readonly baseSha: string;
  readonly now: Date;
  readonly waitDays: number;
  readonly descendsFromBase: (sha: string) => boolean;
}): TagInfo | null {
  const due = input.now.getTime() - input.waitDays * DAY_MS;
  const candidates = input.tags
    .filter((t) => t.tag !== input.base && t.sha !== input.baseSha)
    .filter((t) => {
      const seen = input.seen[t.tag];
      return seen !== undefined && seen.sha === t.sha && Date.parse(seen.firstSeen) <= due;
    })
    .toSorted((a, b) => b.commitTime - a.commitTime);
  return candidates.find((t) => input.descendsFromBase(t.sha)) ?? null;
}

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

/**
 * "open", "closed", "merged <sha>" or "closed by <PR url> (merged)" for an upstream issue or PR
 * URL, or null when gh cannot read it.
 */
export function upstreamState(url: string): string | null {
  const match = /\/(issues|pull|discussions)\/(\d+)$/.exec(url);
  if (!match) return null;
  try {
    if (match[1] === "discussions") {
      const discussion = JSON.parse(
        NodeChildProcess.execFileSync(
          "gh",
          ["api", `repos/${UPSTREAM_REPO}/discussions/${match[2]}`],
          { encoding: "utf8" },
        ),
      ) as { state: string; state_reason?: string | null };
      return discussion.state_reason
        ? `${discussion.state} (${discussion.state_reason})`
        : discussion.state;
    }
    if (match[1] === "pull") {
      const pr = JSON.parse(
        NodeChildProcess.execFileSync(
          "gh",
          ["pr", "view", match[2], "--repo", UPSTREAM_REPO, "--json", "state,mergeCommit"],
          { encoding: "utf8" },
        ),
      ) as { state: string; mergeCommit: { oid: string } | null };
      return pr.state === "MERGED"
        ? `merged ${pr.mergeCommit?.oid ?? ""}`.trim()
        : pr.state.toLowerCase();
    }
    const issue = JSON.parse(
      NodeChildProcess.execFileSync(
        "gh",
        [
          "issue",
          "view",
          match[2],
          "--repo",
          UPSTREAM_REPO,
          "--json",
          "state,closedByPullRequestsReferences",
        ],
        { encoding: "utf8" },
      ),
    ) as { state: string; closedByPullRequestsReferences: { url: string }[] };
    const fixes = issue.closedByPullRequestsReferences.map((pr) => pr.url);
    return issue.state === "CLOSED" && fixes.length > 0
      ? `closed by ${fixes.join(", ")}`
      : issue.state.toLowerCase();
  } catch (error) {
    console.error(`fork sync: cannot read ${url}: ${String(error).split("\n")[0]}`);
    return null;
  }
}

function readJson<T>(path: string, fallback: T): T {
  try {
    return JSON.parse(NodeFS.readFileSync(path, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    throw error;
  }
}

function writeJson(path: string, value: unknown): void {
  NodeFS.writeFileSync(`${path}.tmp`, `${JSON.stringify(value, null, 2)}\n`);
  NodeFS.renameSync(`${path}.tmp`, path);
}

function main(): void {
  const dryRun = process.argv.includes("--dry-run");
  const repo = env("FORK_REPO_DIR");
  const stateDir = env("FORK_STATE_DIR");
  const owner = env("FORK_OWNER_THREAD");
  const waitDays = Number(process.env.FORK_WAIT_DAYS ?? "3");
  NodeFS.mkdirSync(stateDir, { recursive: true });
  const now = new Date();

  const git = (...args: string[]) =>
    NodeChildProcess.execFileSync("git", args, {
      cwd: repo,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const gitOk = (...args: string[]) => {
    try {
      git(...args);
      return true;
    } catch {
      return false;
    }
  };
  const report: string[] = [];

  git("fetch", "--quiet", "origin", "main", "--tags");
  git("fetch", "--quiet", "upstream", "--tags");

  const tags: TagInfo[] = git(
    "for-each-ref",
    "refs/tags",
    "--format=%(refname:short) %(*objectname) %(objectname)",
  )
    .split("\n")
    .map((line) => line.split(" "))
    .filter(([tag]) => tag !== undefined && RELEASE_TAG.test(tag))
    .map(([tag, peeled, direct]) => {
      const sha = peeled || direct!;
      return { tag: tag!, sha, commitTime: Number(git("show", "-s", "--format=%ct", sha)) * 1000 };
    });

  const seenPath = NodePath.join(stateDir, "upstream-seen.json");
  const seen = recordSeen(readJson<SeenTags>(seenPath, {}), tags, now);
  if (!dryRun) writeJson(seenPath, seen);

  const mainSha = git("rev-parse", "origin/main");
  const base = git(
    "describe",
    "--tags",
    "--abbrev=0",
    "--match",
    "v[0-9]*.[0-9]*.[0-9]*",
    "--exclude",
    "*-preview*",
    mainSha,
  );
  const next = pickBase({
    seen,
    tags,
    base,
    baseSha: git("rev-parse", `${base}^{commit}`),
    now,
    waitDays,
    descendsFromBase: (sha) => gitOk("merge-base", "--is-ancestor", base, sha),
  });

  if (dryRun) console.log(`base ${base}, ${tags.length} release tags, next ${next?.tag ?? "none"}`);
  let failed = false;
  if (next !== null) {
    const subjects = (range: string) =>
      git("log", "--format=%s", range).split("\n").filter(Boolean);
    const before = subjects(`${base}..${mainSha}`);
    git("checkout", "--quiet", "-B", "fork-sync", mainSha);
    let rebaseError = "";
    try {
      git("rebase", "--quiet", "--empty=drop", "--onto", next.tag, base, "fork-sync");
    } catch (error) {
      rebaseError = String((error as { stderr?: unknown }).stderr ?? error).trim();
    }
    if (rebaseError !== "") {
      const conflictAt = gitOk("rev-parse", "--verify", "REBASE_HEAD")
        ? git("log", "-1", "--format=%h %s", "REBASE_HEAD")
        : null;
      gitOk("rebase", "--abort");
      const lastLines = rebaseError.split("\n").slice(-3).join(" / ");
      report.push(
        conflictAt === null
          ? `Rebase of main onto ${next.tag} failed without a conflict: ${lastLines}. main stays on ${base}.`
          : `Rebase of main onto ${next.tag} conflicts at ${conflictAt}. main stays on ${base}.`,
      );
      failed = true;
    } else {
      const after = new Set(subjects(`${next.tag}..fork-sync`));
      const dropped = before.filter((s) => !after.has(s));
      if (!dryRun) {
        git("push", "--quiet", "origin", `refs/tags/${next.tag}`);
        git("push", "--quiet", `--force-with-lease=main:${mainSha}`, "origin", "fork-sync:main");
      }
      report.push(
        `${dryRun ? "Would rebase" : "Rebased"} main from ${base} onto ${next.tag}.` +
          (dropped.length > 0 ? ` Dropped, upstream has them: ${dropped.join("; ")}.` : ""),
      );
    }
  }

  // Overlap watch: new upstream PRs and issues matching a change's words.
  const changes = readJson<{ changes: { id: string; terms: string[]; upstream?: string[] }[] }>(
    NodePath.join(repo, "fork/changes.json"),
    { changes: [] },
  ).changes;
  const linkedChanges = changes.map((change) => ({
    id: change.id,
    upstream: change.upstream ?? [],
  }));
  const overlapPath = NodePath.join(stateDir, "overlap-reported.json");
  const reported = readJson<Record<string, string[]>>(overlapPath, {});
  for (const change of changes) {
    const known = new Set(reported[change.id] ?? []);
    const found: string[] = [];
    for (const term of change.terms) {
      for (const kind of ["prs", "issues"]) {
        const out = NodeChildProcess.execFileSync(
          "gh",
          ["search", kind, "--repo", UPSTREAM_REPO, term, "--json", "url,title", "--limit", "20"],
          { encoding: "utf8" },
        );
        for (const hit of JSON.parse(out) as { url: string; title: string }[]) {
          if (!known.has(hit.url)) {
            known.add(hit.url);
            found.push(`${hit.title} ${hit.url}`);
          }
        }
      }
    }
    reported[change.id] = [...known];
    if (found.length > 0) report.push(`Upstream overlap for ${change.id}: ${found.join(" | ")}`);
  }
  if (!dryRun) writeJson(overlapPath, reported);

  // Linked upstream items: an issue closed by a merged PR, or a linked PR merged, means
  // upstream main has the change and our commit should give way to theirs.
  const statesPath = NodePath.join(stateDir, "upstream-states.json");
  const states = readJson<Record<string, string>>(statesPath, {});
  for (const change of linkedChanges) {
    for (const url of change.upstream) {
      const state = upstreamState(url);
      if (state === null) {
        report.push(`Could not read upstream ${url} for ${change.id}; see the sync's log.`);
        continue;
      }
      if (states[url] === state) continue;
      if (states[url] !== undefined || state !== "open") {
        report.push(`Upstream ${state} for ${change.id}: ${url}`);
      }
      states[url] = state;
    }
  }
  if (!dryRun) writeJson(statesPath, states);

  if (report.length > 0) {
    const message = `fork sync: ${report.join("\n")}`;
    if (dryRun) console.log(message);
    else NodeChildProcess.execFileSync("t3", ["thread", "send", owner, "-"], { input: message });
  }
  if (failed) process.exitCode = 1;
}

if (
  process.argv[1] !== undefined &&
  NodePath.resolve(process.argv[1]) === NodeURL.fileURLToPath(import.meta.url)
) {
  main();
}
