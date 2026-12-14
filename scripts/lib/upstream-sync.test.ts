// @effect-diagnostics nodeBuiltinImport:off globalDate:off - A synchronous maintainer script over git.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import { isLinuxHost } from "@t3tools/shared/testing/hostPlatform";
import machineConfig from "../../machine-config.json" with { type: "json" };

import { recordPass } from "../../.github/scripts/check-changed-receipt.cjs";
import {
  claimSyncLease,
  SYNC_LEASE_REF,
  SYNC_LEASE_TTL_MS,
} from "../../.github/scripts/landing-turn.cjs";
import {
  begin,
  checkCommand,
  keepingLease,
  land,
  lockfileCheck,
  recordCheck,
  release,
  RUN_LIMIT_MS,
  status,
  writeReleaseNote,
} from "./upstream-sync.ts";

const START = new Date("2026-11-16T07:00:00Z");
/** Release notes with one bullet per `YYYY-MM-DD — Title` entry. */
const notes = (...entries: Array<string>) =>
  entries.map((entry) => `## ${entry}\n\n- ${entry.split(" — ")[1]}\n`).join("\n");
const later = (minutes: number) => new Date(START.getTime() + minutes * 60_000);

/**
 * Git processes one test may start, its remote sides included. A slow or loaded machine takes a tenth of a second or
 * more to start each, so their count is what brings a test near its timeout there. The budget leaves a little headroom
 * over the heaviest test, so a change that adds Git work to the flows fails here first.
 */
const GIT_PROCESSES_PER_TEST = 200;

// Hooks export GIT_DIR and GIT_INDEX_FILE, and user config can sign or ignore fixture files.
// Git for Windows maps /dev/null to its null device but cannot open NodeOS.devNull (\\.\nul).
function isolateGit() {
  for (const name of Object.keys(process.env)) {
    if (name.startsWith("GIT_")) vi.stubEnv(name, undefined);
  }
  vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  vi.stubEnv("GIT_AUTHOR_NAME", "Fixture");
  vi.stubEnv("GIT_AUTHOR_EMAIL", "fixture@example.invalid");
  vi.stubEnv("GIT_COMMITTER_NAME", "Fixture");
  vi.stubEnv("GIT_COMMITTER_EMAIL", "fixture@example.invalid");
  // Commits, fetches and pushes would each start `git maintenance`: several hundred processes over this file, which
  // a loaded machine starts slowly.
  vi.stubEnv("GIT_CONFIG_COUNT", "1");
  vi.stubEnv("GIT_CONFIG_KEY_0", "maintenance.auto");
  vi.stubEnv("GIT_CONFIG_VALUE_0", "false");
  const traceDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-sync-trace-"));
  const trace = NodePath.join(traceDir, "events");
  vi.stubEnv("GIT_TRACE2_EVENT", trace);
  onTestFinished(() => {
    vi.unstubAllEnvs();
    const events = NodeFS.existsSync(trace) ? NodeFS.readFileSync(trace, "utf8") : "";
    NodeFS.rmSync(traceDir, { recursive: true, force: true });
    const started = events.split("\n").filter((line) => line.includes('"event":"start"')).length;
    expect(started, "Git processes the test started").toBeLessThanOrEqual(GIT_PROCESSES_PER_TEST);
  });
}

const git = (cwd: string, ...args: Array<string>) =>
  NodeChildProcess.execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function writeFiles(cwd: string, files: Record<string, string | Buffer>) {
  for (const [file, content] of Object.entries(files)) {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(cwd, file)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(cwd, file), content);
  }
}

function commitFiles(cwd: string, files: Record<string, string | Buffer>, message: string) {
  writeFiles(cwd, files);
  git(cwd, "add", ".");
  git(cwd, "commit", "-q", "-m", message);
}

/**
 * origin and upstream share a first commit, with `seed` in it; upstream adds `upstream` (`upstream.txt`) unless
 * `upToDate`. Upstream's repository seeds origin, and changes land on main straight in origin's repository: each
 * process a test starts costs it a tenth of a second or more on a loaded machine.
 */
function fixture(
  options: {
    readonly upToDate?: boolean;
    readonly seed?: Record<string, string>;
    readonly upstream?: Record<string, string>;
  } = {},
) {
  isolateGit();
  const root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-sync-")));
  onTestFinished(() => NodeFS.rmSync(root, { recursive: true, force: true }));
  const path = (name: string) => NodePath.join(root, name);
  const upstream = path("upstream");
  git(root, "init", "-q", "-b", "main", "upstream");
  commitFiles(
    upstream,
    {
      "docs/release-notes.md": notes("2026-11-01 — Old"),
      "shared.txt": "a\n",
      ...options.seed,
    },
    "A",
  );
  // Git leaves GIT_CONFIG_COUNT out of the receive-pack a local push starts, so origin keeps the setting itself.
  git(root, "clone", "-q", "--bare", "-c", "maintenance.auto=false", upstream, "origin.git");
  if (options.upToDate !== true) {
    commitFiles(upstream, options.upstream ?? { "upstream.txt": "upstream\n" }, "U");
  }
  git(root, "clone", "-q", path("origin.git"), "checkout");
  git(path("checkout"), "remote", "add", "upstream", upstream);
  git(
    path("checkout"),
    "worktree",
    "add",
    "-q",
    path("sync"),
    "-b",
    "sync/upstream-x",
    "origin/main",
  );
  const sync = path("sync");
  return {
    sync,
    originMain: () => git(path("origin.git"), "rev-parse", "main"),
    /** What origin's sync lease holds, or null without one. */
    originLease: (): { expires_at: string; paths: Array<string> } | null => {
      const [line = ""] = git(
        path("origin.git"),
        "for-each-ref",
        "--format=%(contents)",
        SYNC_LEASE_REF,
      ).split("\n");
      return line === "" ? null : JSON.parse(line);
    },
    head: () => git(sync, "rev-parse", "HEAD"),
    /** Upstream gains a commit for each title, before the sync begins. */
    addUpstreamCommits: (...titles: Array<string>) => {
      for (const title of titles) {
        git(upstream, "commit", "-q", "--allow-empty", "-m", title);
      }
    },
    /** Another change lands on main while the sync runs; `write` adds names a string cannot hold. */
    advanceMain: (files: Record<string, string | Buffer>, write?: (cwd: string) => void) => {
      // A work tree of only the change, over an index of main kept beside it: the commit is main plus the change.
      const change = NodeFS.mkdtempSync(NodePath.join(root, "main-"));
      writeFiles(change, files);
      write?.(change);
      const onMain = (...args: Array<string>) =>
        NodeChildProcess.execFileSync(
          "git",
          [`--git-dir=${path("origin.git")}`, `--work-tree=${change}`, ...args],
          { cwd: change, env: { ...process.env, GIT_INDEX_FILE: `${change}.index` } },
        );
      onMain("read-tree", "main");
      onMain("add", "--ignore-removal", ".");
      onMain("commit", "-q", "-m", "elsewhere");
    },
    /** Upstream moves on after the sync merged it. */
    advanceUpstream: (files: Record<string, string>) => {
      commitFiles(upstream, files, "upstream later");
    },
  };
}

/** The receipt check:changed records when it passes for `covers`. */
function recordReceipt(worktree: string, covers: ReturnType<typeof checkCommand>["covers"]) {
  recordPass(worktree, git(worktree, "rev-parse", `${covers.commit}^{tree}`), covers.base);
}

/** Step 7a passes for the checkout as it is. */
function passCheck(worktree: string) {
  const { covers } = checkCommand(worktree, {});
  recordReceipt(worktree, covers);
  recordCheck(worktree, covers);
}

/** Step 8's answer to `verify`: the sync branch fast-forwards to the merge `land` made. */
function fastForward(worktree: string, result: Awaited<ReturnType<typeof land>>): string {
  if (result.status !== "verify") throw new Error(`land answered ${result.status}, not verify`);
  git(worktree, "merge", "-q", "--ff-only", result.commit);
  return result.commit;
}

describe("upstream sync", () => {
  it("does nothing when main already has upstream", () => {
    const repo = fixture({ upToDate: true });
    expect(begin(repo.sync, START)).toMatchObject({ status: "up-to-date" });
  });

  it("merges upstream into the frozen base and lands it while main has not moved", async () => {
    const repo = fixture();
    const frozen = repo.originMain();
    expect(begin(repo.sync, START)).toMatchObject({ status: "merged", base: frozen });
    passCheck(repo.sync);
    expect(await land(repo.sync, later(60))).toEqual({ status: "landed", commit: repo.head() });
    expect(repo.originMain()).toBe(repo.head());
  });

  it("names the files upstream conflicts on as the checkout spells them", () => {
    const names = [" leading.txt", "upstream.txt", "über.txt"];
    const both = (content: string) => Object.fromEntries(names.map((file) => [file, content]));
    const repo = fixture({ upstream: both("upstream\n") });
    commitFiles(repo.sync, both("ours\n"), "ours");
    expect(begin(repo.sync, START)).toMatchObject({ status: "conflicts", conflicts: names });
  });

  it("merges a main that moved into the checked commit without moving the checkout, and lands the merge once the sync fast-forwards to it and checks it", async () => {
    const repo = fixture();
    begin(repo.sync, START);
    passCheck(repo.sync);
    const checked = repo.head();
    repo.advanceMain({ "other.txt": "other\n" });
    const moved = repo.originMain();
    const result = await land(repo.sync, later(60));
    expect(result).toMatchObject({ status: "verify", base: moved });
    expect([repo.head(), NodeFS.existsSync(NodePath.join(repo.sync, "other.txt"))]).toEqual([
      checked,
      false,
    ]);
    expect(await land(repo.sync, later(90))).toEqual({
      status: "unchecked",
      head: checked,
      checked: null,
    });
    const merge = fastForward(repo.sync, result);
    expect([
      git(repo.sync, "rev-parse", "HEAD", "HEAD^1", "HEAD^2"),
      status(repo.sync, later(90)).attempts.at(-1),
      repo.originMain(),
    ]).toMatchObject([[merge, checked, moved].join("\n"), { commit: moved, merge }, moved]);
    passCheck(repo.sync);
    expect(await land(repo.sync, later(120))).toEqual({ status: "landed", commit: repo.head() });
  });

  it("asks for the checks against a main the checked commit already holds, without merging", async () => {
    const repo = fixture();
    begin(repo.sync, START);
    repo.advanceMain({ "other.txt": "other\n" });
    git(repo.sync, "fetch", "-q", "origin");
    git(repo.sync, "merge", "-q", "--no-ff", "origin/main", "-m", "main by hand");
    const checked = repo.head();
    passCheck(repo.sync);
    expect(await land(repo.sync, later(60))).toEqual({
      status: "verify",
      base: repo.originMain(),
      commit: checked,
    });
    expect(repo.head()).toBe(checked);
  });

  it.each([
    { report: "a short conflict report", paths: [] },
    // merge-tree names each conflict's path five times, so these take its report to 1.4 MB, past spawnSync's 1 MiB
    // default.
    {
      report: "a conflict report past 1 MiB",
      paths: Array.from(
        { length: 1500 },
        (_, index) => `conflicts/${String(index).padStart(4, "0")}-${"x".repeat(150)}.txt`,
      ),
    },
  ])(
    "holds without merging when main conflicts with the sync, naming the files from $report",
    async ({ paths }) => {
      const both = (content: string) =>
        Object.fromEntries(["upstream.txt", ...paths].map((file) => [file, content]));
      const repo = fixture({ upstream: both("upstream\n") });
      begin(repo.sync, START);
      passCheck(repo.sync);
      const synced = repo.head();
      repo.advanceMain(both("ours\n"));
      const main = repo.originMain();
      expect(await land(repo.sync, later(60))).toEqual({
        status: "hold",
        reason: "conflicts",
        conflicts: [...paths, "upstream.txt"],
      });
      expect(repo.head()).toBe(synced);
      expect(git(repo.sync, "status", "--porcelain")).toBe("");
      expect(repo.originMain()).toBe(main);
      expect(status(repo.sync, later(60)).mergesLeft).toBe(1);
    },
  );

  it("writes the tranche's release note from upstream's titles and moves the base's notes into the file", () => {
    const repo = fixture({
      seed: { "docs/release-notes.d/2026-11-10-held.md": notes("2026-11-10 — Held") },
    });
    repo.addUpstreamCommits(
      "fix(web): keep @types/node out of T3 Code builds (#12)",
      "chore(deps): bump vite (#13)",
      "Show the model beside each turn (#14)",
      "feat(mobile): swipe to settle a thread (#15) (#16)",
      "test: cover settling",
      // A title that is only its pull request number says nothing.
      "fix: (#17)",
    );
    begin(repo.sync, START);
    const read = (file: string) => NodeFS.readFileSync(NodePath.join(repo.sync, file), "utf8");
    const short = git(repo.sync, "rev-parse", "--short", "upstream/main");
    const today = new Date(2026, 10, 16, 12);
    const fragment = `docs/release-notes.d/2026-11-16-upstream-sync-${short}.md`;

    expect(writeReleaseNote(repo.sync, today)).toEqual({ fragment, compiled: 1 });
    expect(read(fragment)).toBe(
      [
        `## 2026-11-16 — Updates from T3 Code (${short})`,
        "",
        "- Swipe to settle a thread.",
        "- Show the model beside each turn.",
        "- Keep `@types/node` out of T3.CodeShip builds.",
        // The fixture's own upstream commit.
        "- U.",
        "",
      ].join("\n"),
    );
    expect(read("docs/release-notes.md")).toBe(notes("2026-11-10 — Held", "2026-11-01 — Old"));
    expect(NodeFS.readdirSync(NodePath.join(repo.sync, "docs/release-notes.d"))).toEqual([
      NodePath.basename(fragment),
    ]);

    // A run repeated, on a later day too, keeps the note the sync may have edited.
    NodeFS.appendFileSync(NodePath.join(repo.sync, fragment), "- Edited.\n");
    const edited = read(fragment);
    expect(writeReleaseNote(repo.sync, new Date(2026, 10, 17, 12))).toEqual({
      fragment,
      compiled: 0,
    });
    expect(read(fragment)).toBe(edited);
  });

  it("merges main's new release note fragments beside the sync's, with no merge driver", async () => {
    const repo = fixture({
      seed: { "docs/release-notes.d/2026-11-10-held.md": notes("2026-11-10 — Held") },
    });
    begin(repo.sync, START);
    const { fragment } = writeReleaseNote(repo.sync, new Date(2026, 10, 16, 12));
    git(repo.sync, "add", "-A", "docs");
    git(repo.sync, "commit", "-q", "-m", "release notes");
    passCheck(repo.sync);
    const own = "docs/release-notes.d/2026-11-16-main.md";
    repo.advanceMain({ [own]: notes("2026-11-16 — Main") });
    fastForward(repo.sync, await land(repo.sync, later(60)));
    expect(NodeFS.readdirSync(NodePath.join(repo.sync, "docs/release-notes.d")).toSorted()).toEqual(
      [own, fragment].map((file) => NodePath.basename(file)).toSorted(),
    );
  });

  it("holds when merging main leaves a decision Git names only in its messages", async () => {
    const repo = fixture({ seed: { "z/b": "b\n", "z/c": "c\n" } });
    begin(repo.sync, START);
    git(repo.sync, "rm", "-q", "-r", "z");
    commitFiles(repo.sync, { "y/b": "b\n", "w/c": "c\n" }, "split z");
    passCheck(repo.sync);
    const checked = repo.head();
    repo.advanceMain({ "z/d": "d\n" });
    expect(await land(repo.sync, later(60))).toEqual({
      status: "hold",
      reason: "conflicts",
      conflicts: ["z"],
    });
    expect(repo.head()).toBe(checked);
  });

  // Only Linux file systems hold a name that is not UTF-8.
  it.runIf(isLinuxHost)(
    "stops at conflicted names that are not UTF-8 instead of merging them",
    async () => {
      const repo = fixture();
      begin(repo.sync, START);
      // The names differ only in a byte UTF-8 cannot decode, so a lossy read gives both one name.
      const writeNames = (content: string) => (cwd: string) => {
        for (const byte of [0x80, 0x81]) {
          NodeFS.writeFileSync(
            Buffer.concat([Buffer.from(`${cwd}/a`), Buffer.from([byte])]),
            content,
          );
        }
      };
      writeNames("sync\n")(repo.sync);
      commitFiles(repo.sync, {}, "names");
      passCheck(repo.sync);
      repo.advanceMain({}, writeNames("main\n"));
      await expect(land(repo.sync, later(60))).rejects.toThrow(/not UTF-8, so rename it/);
    },
  );

  it("holds after three merges while main keeps moving", async () => {
    const repo = fixture();
    begin(repo.sync, START);
    for (const [index, minutes] of [30, 60].entries()) {
      passCheck(repo.sync);
      repo.advanceMain({ [`main-${index}.txt`]: "main\n" });
      fastForward(repo.sync, await land(repo.sync, later(minutes)));
    }
    passCheck(repo.sync);
    repo.advanceMain({ "main-last.txt": "main\n" });
    const main = repo.originMain();
    expect(await land(repo.sync, later(90))).toEqual({
      status: "hold",
      reason: "merge-limit",
      conflicts: [],
    });
    expect(repo.originMain()).toBe(main);
  });

  it("starts new bounds on a held branch, keeping the upstream it merged when upstream moved on", async () => {
    const repo = fixture();
    const frozen = repo.originMain();
    begin(repo.sync, START);
    const merged = git(repo.sync, "rev-parse", "upstream/main");
    repo.advanceUpstream({ "upstream-later.txt": "later\n" });
    const followUp = NodePath.join(NodePath.dirname(repo.sync), "follow-up");
    git(repo.sync, "worktree", "add", "-q", followUp, "-b", "follow-up", "sync/upstream-x");
    expect(begin(followUp, later(600))).toEqual({
      status: "resumed",
      base: frozen,
      upstream: merged,
      conflicts: [],
    });
    expect(git(followUp, "rev-parse", "HEAD")).toBe(repo.head());
    expect(status(followUp, later(600))).toMatchObject({ mergesLeft: 3, minutesLeft: 180 });
    passCheck(followUp);
    expect(await land(followUp, later(610))).toEqual({ status: "landed", commit: repo.head() });
  });

  /** A sync whose land held on a conflict with main, and a worktree of its branch to resume it in. */
  async function heldOnMain() {
    const repo = fixture();
    begin(repo.sync, START);
    commitFiles(
      repo.sync,
      { "docs/release-notes.d/2026-11-16-sync.md": notes("2026-11-16 — Sync") },
      "notes",
    );
    passCheck(repo.sync);
    repo.advanceMain({
      "upstream.txt": "ours\n",
      "docs/release-notes.d/2026-11-18-main.md": notes("2026-11-18 — Main"),
    });
    expect(await land(repo.sync, later(60))).toMatchObject({ status: "hold", reason: "conflicts" });
    const followUp = NodePath.join(NodePath.dirname(repo.sync), "follow-up");
    git(repo.sync, "worktree", "add", "-q", followUp, "-b", "follow-up", "sync/upstream-x");
    return { repo, followUp };
  }

  it("merges the main a held branch conflicted with when it resumes, leaving only the real conflicts", async () => {
    const { repo, followUp } = await heldOnMain();
    // Only begin's own fetch sees this commit; land's fetch before the hold did not.
    repo.advanceMain({ "later.txt": "later\n" });
    const main = repo.originMain();
    const expiresAt = new Date(later(600).getTime() + SYNC_LEASE_TTL_MS).toISOString();
    expect(begin(followUp, later(600))).toEqual({
      status: "resumed",
      base: main,
      upstream: git(followUp, "rev-parse", "upstream/main"),
      conflicts: ["upstream.txt"],
      lease: { held: true, expiresAt, paths: 1 },
    });
    expect(repo.originLease()).toMatchObject({ expires_at: expiresAt, paths: ["upstream.txt"] });
    expect(NodeFS.readdirSync(NodePath.join(followUp, "docs/release-notes.d")).toSorted()).toEqual([
      "2026-11-16-sync.md",
      "2026-11-18-main.md",
    ]);
    commitFiles(followUp, { "upstream.txt": "resolved\n" }, "resolve");
    expect(status(followUp, later(600)).mergesLeft).toBe(2);
    passCheck(followUp);
    const resolved = git(followUp, "rev-parse", "HEAD");
    expect(await land(followUp, later(610))).toEqual({ status: "landed", commit: resolved });
    expect(repo.originMain()).toBe(resolved);
    expect(repo.originLease()).toBeNull();
  });

  it("neither checks nor lands a resumed branch whose chat aborted the merge begin left to resolve", async () => {
    const { repo, followUp } = await heldOnMain();
    const main = repo.originMain();
    expect(begin(followUp, later(600))).toMatchObject({ base: main, conflicts: ["upstream.txt"] });
    git(followUp, "merge", "--abort");
    const aborted = git(followUp, "rev-parse", "HEAD");
    expect(() => checkCommand(followUp, {})).toThrow("merge the base again");
    expect(await land(followUp, later(610))).toEqual({
      status: "unchecked",
      head: aborted,
      checked: null,
    });
    expect(repo.originMain()).toBe(main);
  });

  it("checks against the base in the run's state, which moves with each merged main, and records only a pass the push gate takes", async () => {
    const repo = fixture();
    const frozen = repo.originMain();
    begin(repo.sync, START);
    expect(checkCommand(repo.sync, {})).toEqual({
      args: ["run", "check:changed", frozen],
      env: { CHECK_CHANGED_TIMEOUT: "3600" },
      covers: { commit: repo.head(), base: frozen },
    });
    expect(() => recordCheck(repo.sync, checkCommand(repo.sync, {}).covers)).toThrow(
      "no pass the push gate takes",
    );
    passCheck(repo.sync);
    expect(status(repo.sync, later(30)).checked).toBe(repo.head());
    repo.advanceMain({ "other.txt": "other\n" });
    const result = await land(repo.sync, later(60));
    expect(status(repo.sync, later(60)).checked).toBeNull();
    expect(() => checkCommand(repo.sync, {})).toThrow("does not hold the run's base");
    fastForward(repo.sync, result);
    expect(checkCommand(repo.sync, { CHECK_CHANGED_TIMEOUT: "60" })).toEqual({
      args: ["run", "check:changed", repo.originMain()],
      env: { CHECK_CHANGED_TIMEOUT: "60" },
      covers: { commit: repo.head(), base: repo.originMain() },
    });
  });

  it("holds once three hours have passed, even when it could land", async () => {
    const repo = fixture();
    const frozen = repo.originMain();
    begin(repo.sync, START);
    passCheck(repo.sync);
    const deadline = new Date(START.getTime() + RUN_LIMIT_MS);
    expect(status(repo.sync, later(170)).minutesLeft).toBe(10);
    expect(await land(repo.sync, deadline)).toEqual({
      status: "hold",
      reason: "time-limit",
      conflicts: [],
    });
    expect(repo.originMain()).toBe(frozen);
  });

  it("reports a landing whose push reply was lost as landed, past the time limit too", async () => {
    const repo = fixture();
    begin(repo.sync, START);
    passCheck(repo.sync);
    git(repo.sync, "push", "-q", "origin", "HEAD:main");
    expect(await land(repo.sync, new Date(START.getTime() + RUN_LIMIT_MS + 60_000))).toEqual({
      status: "landed",
      commit: repo.head(),
    });
  });

  it("reports the checked commit as landed when its checkout moves during a push whose reply was lost", async () => {
    const repo = fixture();
    begin(repo.sync, START);
    passCheck(repo.sync);
    const merged = repo.head();
    const lostReply = ({ head }: { readonly head: string }) => {
      git(repo.sync, "push", "-q", "origin", `${head}:main`);
      git(repo.sync, "reset", "-q", "--hard", "HEAD~1");
      throw new Error("the push's reply was lost");
    };
    expect(await land(repo.sync, later(60), lostReply)).toEqual({
      status: "landed",
      commit: merged,
    });
  });

  it("lands only the commit the checks passed for, not a checkout that left it for a commit main holds", async () => {
    const repo = fixture();
    begin(repo.sync, START);
    const synced = repo.head();
    commitFiles(repo.sync, { "fix.txt": "fix\n" }, "fix");
    passCheck(repo.sync);
    const checked = repo.head();
    git(repo.sync, "push", "-q", "origin", `${synced}:main`);
    git(repo.sync, "reset", "-q", "--hard", synced);
    expect(await land(repo.sync, later(60))).toEqual({
      status: "unchecked",
      head: synced,
      checked,
    });
    const during = checkCommand(repo.sync, {}).covers;
    recordReceipt(repo.sync, during);
    commitFiles(repo.sync, { "late.txt": "late\n" }, "late");
    expect(() => recordCheck(repo.sync, during)).toThrow("during the check");
    expect(status(repo.sync, later(60)).checked).toBe(checked);
  });

  it("reports a checkout that leaves the checked commit while it lands, and neither pushes it nor merges main into it", async () => {
    const repo = fixture();
    const frozen = repo.originMain();
    begin(repo.sync, START);
    passCheck(repo.sync);
    const checked = repo.head();
    const moveCheckout = () => {
      git(repo.sync, "reset", "-q", "--hard", frozen);
      throw new Error("the checkout moved off");
    };
    // Main moved too, so a merge of the checked commit would be offered for a checkout that left it.
    const switchedWhileMainMoved = () => {
      repo.advanceMain({ "elsewhere.txt": "elsewhere\n" });
      git(repo.sync, "switch", "-q", "-c", "topic", frozen);
      throw new Error("the checkout moved off");
    };
    for (const push of [moveCheckout, switchedWhileMainMoved]) {
      git(repo.sync, "reset", "-q", "--hard", checked);
      expect(await land(repo.sync, later(60), push)).toEqual({
        status: "unchecked",
        head: frozen,
        checked,
      });
    }
    expect([
      git(repo.sync, "rev-parse", "topic"),
      git(repo.sync, "rev-parse", "sync/upstream-x"),
      status(repo.sync, later(60)).attempts.length,
    ]).toEqual([frozen, checked, 1]);
  });

  it("refuses to check a checkout without the upstream merge, such as main or a commit with its tree on main", async () => {
    const repo = fixture();
    const frozen = repo.originMain();
    begin(repo.sync, START);
    const sibling = git(repo.sync, "commit-tree", "HEAD^{tree}", "-p", frozen, "-m", "same tree");
    for (const commit of [frozen, sibling]) {
      git(repo.sync, "reset", "-q", "--hard", commit);
      expect(() => checkCommand(repo.sync, {})).toThrow("does not hold upstream");
    }
    expect(await land(repo.sync, later(60))).toEqual({
      status: "unchecked",
      head: sibling,
      checked: null,
    });
    expect(repo.originMain()).toBe(frozen);
  });

  it("refuses to check or land a worktree with untracked files or files marked assume-unchanged", async () => {
    const repo = fixture();
    begin(repo.sync, START);
    passCheck(repo.sync);
    git(repo.sync, "config", "status.showUntrackedFiles", "no");
    NodeFS.writeFileSync(NodePath.join(repo.sync, "untracked.txt"), "new\n");
    expect(() => checkCommand(repo.sync, {})).toThrow("untracked files included");
    await expect(land(repo.sync, later(60))).rejects.toThrow("untracked files included");
    NodeFS.rmSync(NodePath.join(repo.sync, "untracked.txt"));
    git(repo.sync, "update-index", "--assume-unchanged", "shared.txt");
    expect(() => checkCommand(repo.sync, {})).toThrow("untracked files included");
    await expect(land(repo.sync, later(60))).rejects.toThrow("untracked files included");
  });

  it("surfaces releaseConfirmed: false when push lands the commit without confirming lease release", async () => {
    const repo = fixture();
    begin(repo.sync, START);
    passCheck(repo.sync);
    const merged = repo.head();
    const unconfirmedPush = ({ head }: { readonly head: string }) => {
      git(repo.sync, "push", "-q", "origin", `${head}:main`);
      return false;
    };
    expect(await land(repo.sync, later(60), unconfirmedPush)).toEqual({
      status: "landed",
      commit: merged,
      releaseConfirmed: false,
    });
    expect(repo.originMain()).toBe(merged);
  });
});

describe("upstream sync lease", () => {
  const expiryFrom = (time: Date) => new Date(time.getTime() + SYNC_LEASE_TTL_MS).toISOString();
  /** A run with `contested.txt` to resolve, and `resolve` to commit its resolution. */
  function conflicted() {
    const repo = fixture({ upstream: { "contested.txt": "upstream\n" } });
    commitFiles(repo.sync, { "contested.txt": "ours\n" }, "ours");
    const resolve = () => {
      commitFiles(repo.sync, { "contested.txt": "both\n" }, "resolved");
      passCheck(repo.sync);
    };
    return { ...repo, resolve };
  }

  it("leases the files begin leaves to resolve and the files that import them, unless too many do", () => {
    const wide = "packages/shared/src/wide.ts";
    const conflicts = ["apps/web/src/lib/view.ts", "packages/shared/src/thing.ts", wide];
    const wideImporters = Object.fromEntries(
      Array.from({ length: 51 }, (_, index) => [
        `packages/shared/src/uses-wide-${index}.ts`,
        'import "./wide";\n',
      ]),
    );
    const both = (content: string) => Object.fromEntries(conflicts.map((file) => [file, content]));
    const importers = {
      "apps/web/src/relative.ts": 'import { view } from "./lib/view";\n',
      "apps/web/src/aliased.ts": 'import { view } from "~/lib/view";\n',
      "apps/server/src/packaged.ts": 'export {\n  thing,\n} from "@t3tools/shared/thing";\n',
    };
    const repo = fixture({
      seed: {
        ...both("seed\n"),
        ...importers,
        ...wideImporters,
        "packages/shared/package.json": JSON.stringify({
          name: "@t3tools/shared",
          exports: { "./thing": "./src/thing.ts" },
        }),
        // Imports an importer, and spells apps/web's alias outside apps/web.
        "apps/web/src/indirect.ts": 'import "./relative";\n',
        "apps/server/src/other-alias.ts": 'import "~/lib/view";\n',
      },
      upstream: both("upstream\n"),
    });
    commitFiles(repo.sync, both("ours\n"), "ours");

    const begun = begin(repo.sync, START);

    const paths = [...conflicts, ...Object.keys(importers)].toSorted();
    expect(begun).toMatchObject({
      status: "conflicts",
      conflicts,
      lease: { held: true, expiresAt: expiryFrom(START), paths: paths.length, wide: [wide] },
    });
    expect(repo.originLease()).toMatchObject({ expires_at: expiryFrom(START), paths });
  });

  it("takes no lease for a merge that leaves nothing to resolve", () => {
    const repo = fixture();
    expect(begin(repo.sync, START)).not.toHaveProperty("lease");
    expect(status(repo.sync, later(30))).not.toHaveProperty("lease");
    expect(repo.originLease()).toBeNull();
  });

  it("renews the lease on status, and through verify and unchecked, until it lands", async () => {
    const repo = conflicted();
    begin(repo.sync, START);
    expect(status(repo.sync, later(45)).lease).toEqual({
      held: true,
      expiresAt: expiryFrom(later(45)),
      paths: 1,
    });
    repo.resolve();
    repo.advanceMain({ "other.txt": "other\n" });
    const verify = await land(repo.sync, later(60));
    expect([verify.status, repo.originLease()?.expires_at]).toEqual([
      "verify",
      expiryFrom(later(60)),
    ]);
    expect((await land(repo.sync, later(70))).status).toBe("unchecked");
    expect(repo.originLease()?.expires_at).toBe(expiryFrom(later(70)));
    fastForward(repo.sync, verify);
    passCheck(repo.sync);

    expect(await land(repo.sync, later(90))).toEqual({ status: "landed", commit: repo.head() });
    expect(repo.originLease()).toBeNull();
  });

  it("renews the lease at each heartbeat of a check", async () => {
    const repo = conflicted();
    begin(repo.sync, START);
    repo.resolve();
    vi.useFakeTimers({ now: later(60) });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const reports: Array<string> = [];

    const expiries = await keepingLease(
      repo.sync,
      async () => {
        const seen = [repo.originLease()?.expires_at];
        for (let heartbeat = 0; heartbeat < 2; heartbeat++) {
          await vi.advanceTimersByTimeAsync(10 * 60_000);
          seen.push(repo.originLease()?.expires_at);
        }
        return seen;
      },
      (text) => reports.push(text),
    );

    expect(expiries).toEqual([later(60), later(70), later(80)].map(expiryFrom));
    expect(reports).toEqual([]);
  });

  it.each([
    {
      end: "main conflicts with it",
      run: async (repo: ReturnType<typeof conflicted>) => {
        repo.resolve();
        repo.advanceMain({ "contested.txt": "main\n" });
        expect(await land(repo.sync, later(60))).toMatchObject({
          status: "hold",
          reason: "conflicts",
        });
      },
    },
    {
      end: "land finds it out of time",
      run: async (repo: ReturnType<typeof conflicted>) => {
        const deadline = new Date(START.getTime() + RUN_LIMIT_MS);
        expect(await land(repo.sync, deadline)).toMatchObject({ reason: "time-limit" });
      },
    },
    {
      end: "status finds it out of time",
      run: async (repo: ReturnType<typeof conflicted>) => {
        const deadline = new Date(START.getTime() + RUN_LIMIT_MS);
        expect(status(repo.sync, deadline).lease).toMatchObject({ held: false });
      },
    },
    {
      end: "the sync gives up",
      run: async (repo: ReturnType<typeof conflicted>) => {
        expect(release(repo.sync)).toEqual({ status: "released", released: true });
        expect(release(repo.sync)).toEqual({ status: "released", released: false });
      },
    },
  ])("releases the lease for good when $end", async ({ run }) => {
    const repo = conflicted();
    begin(repo.sync, START);
    expect(repo.originLease()).not.toBeNull();

    await run(repo);

    expect(status(repo.sync, later(61))).not.toHaveProperty("lease");
    expect(repo.originLease()).toBeNull();
  });

  it("keeps land's result and names the error when origin refuses the release, which release retries", async () => {
    const repo = conflicted();
    begin(repo.sync, START);
    repo.resolve();
    const origin = git(repo.sync, "remote", "get-url", "origin");
    const landsThenLosesOrigin = ({ head }: { readonly head: string }) => {
      git(repo.sync, "push", "-q", "origin", `${head}:main`);
      git(repo.sync, "remote", "set-url", "--push", "origin", `${origin}-gone`);
      return true;
    };

    expect(await land(repo.sync, later(60), landsThenLosesOrigin)).toMatchObject({
      status: "landed",
      leaseError: expect.stringContaining("git push failed"),
    });
    expect(repo.originLease()).not.toBeNull();

    git(repo.sync, "remote", "set-url", "--push", "origin", origin);
    expect(release(repo.sync)).toEqual({ status: "released", released: true });
    expect(repo.originLease()).toBeNull();
  });

  it("reports another sync's live lease instead of taking it", () => {
    const repo = conflicted();
    const other = claimSyncLease({
      cwd: repo.sync,
      remote: "origin",
      upstream: "a".repeat(40),
      run: "another run",
      paths: ["elsewhere.txt"],
      now: () => START.getTime(),
    });

    expect(begin(repo.sync, START)).toMatchObject({
      lease: { held: false, reason: expect.stringContaining(other.expiresAt ?? "no expiry") },
    });
    expect(repo.originLease()?.paths).toEqual(["elsewhere.txt"]);
  });

  it("leaves a live lease that another run took for the same tranche alone", () => {
    const repo = conflicted();
    const begun = begin(repo.sync, START);
    if (begun.status !== "conflicts") throw new Error(`begin: ${begun.status}`);

    const other = claimSyncLease({
      cwd: repo.sync,
      remote: "origin",
      upstream: begun.upstream,
      run: "another run",
      paths: [],
      now: () => later(5).getTime(),
    });

    expect(other).toEqual({ held: false, expiresAt: expiryFrom(START) });
    expect(repo.originLease()?.paths).toEqual(["contested.txt"]);
  });

  it("leases a resumed run's earlier resolutions and what main conflicts with now", async () => {
    const repo = conflicted();
    begin(repo.sync, START);
    commitFiles(repo.sync, { "contested.txt": "both\n", "shared.txt": "sync\n" }, "resolved");
    passCheck(repo.sync);
    repo.advanceMain({ "shared.txt": "main\n" });
    expect(await land(repo.sync, later(60))).toMatchObject({ reason: "conflicts" });
    const followUp = NodePath.join(NodePath.dirname(repo.sync), "follow-up");
    git(repo.sync, "worktree", "add", "-q", followUp, "-b", "follow-up", "sync/upstream-x");

    expect(begin(followUp, later(600))).toMatchObject({
      status: "resumed",
      lease: { held: true, paths: 2 },
    });
    expect(repo.originLease()?.paths).toEqual(["contested.txt", "shared.txt"]);
  });

  /** A resolved `conflicted()` run, its lease released as a held land does, and a worktree of its branch to resume in. */
  function resolvedAndHeld() {
    const repo = conflicted();
    begin(repo.sync, START);
    repo.resolve();
    expect(release(repo.sync)).toEqual({ status: "released", released: true });
    const followUp = NodePath.join(NodePath.dirname(repo.sync), "follow-up");
    git(repo.sync, "worktree", "add", "-q", followUp, "-b", "follow-up", "sync/upstream-x");
    return { repo, followUp };
  }

  it("leases a resumed run's earlier resolutions when main has not moved, and land releases it", async () => {
    const { repo, followUp } = resolvedAndHeld();

    expect(begin(followUp, later(600))).toMatchObject({
      status: "resumed",
      conflicts: [],
      lease: { held: true, expiresAt: expiryFrom(later(600)), paths: 1 },
    });
    expect(repo.originLease()?.paths).toEqual(["contested.txt"]);

    passCheck(followUp);
    expect(await land(followUp, later(610))).toMatchObject({ status: "landed" });
    expect(repo.originLease()).toBeNull();
  });

  it("leases a resumed run's earlier resolutions when main merges in cleanly", () => {
    const { repo, followUp } = resolvedAndHeld();
    repo.advanceMain({ "later.txt": "later\n" });

    expect(begin(followUp, later(600))).toMatchObject({
      status: "resumed",
      conflicts: [],
      lease: { held: true, paths: 1 },
    });
    expect(repo.originLease()?.paths).toEqual(["contested.txt"]);
  });

  it("leases the files a custom merge driver conflicts on when main merges in", () => {
    const repo = fixture({
      seed: {
        ".gitattributes": "driven.txt merge=refuse\n",
        "driven.txt": "1\n2\n3\n4\n5\n6\n7\n8\n9\n",
      },
    });
    git(repo.sync, "config", "merge.refuse.driver", "false");
    git(repo.sync, "commit", "-q", "--allow-empty", "-m", "branch work");
    const followUp = NodePath.join(NodePath.dirname(repo.sync), "follow-up");
    begin(repo.sync, START);
    expect(release(repo.sync)).toEqual({ status: "released", released: false });
    git(repo.sync, "worktree", "add", "-q", followUp, "-b", "follow-up", "sync/upstream-x");
    commitFiles(followUp, { "driven.txt": "one\n2\n3\n4\n5\n6\n7\n8\n9\n" }, "ours");
    repo.advanceMain({ "driven.txt": "1\n2\n3\n4\n5\n6\n7\n8\nnine\n" });

    expect(begin(followUp, later(600))).toMatchObject({
      status: "resumed",
      conflicts: ["driven.txt"],
      lease: { held: true },
    });
    expect(repo.originLease()?.paths).toContain("driven.txt");
  });

  it("releases the lease when land holds on the merge limit", async () => {
    const repo = conflicted();
    begin(repo.sync, START);
    repo.resolve();
    for (const [index, minutes] of [30, 60].entries()) {
      repo.advanceMain({ [`main-${index}.txt`]: "main\n" });
      fastForward(repo.sync, await land(repo.sync, later(minutes)));
      passCheck(repo.sync);
    }
    expect(repo.originLease()).not.toBeNull();
    repo.advanceMain({ "main-last.txt": "main\n" });

    expect(await land(repo.sync, later(90))).toMatchObject({ reason: "merge-limit" });
    expect(repo.originLease()).toBeNull();
  });
});

describe("upstream sync lockfile", () => {
  const lock = (...ids: Array<string>) =>
    `lockfileVersion: '9.0'\n\npackages:\n\n${ids
      .map((id) => `  ${id}:\n    resolution: {integrity: sha512-${id}}\n`)
      .join("\n")}\nsnapshots: {}\n`;

  it("accounts for the merge in progress, then for the merge commit, against both parents", () => {
    isolateGit();
    const root = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-lock-")),
    );
    onTestFinished(() => NodeFS.rmSync(root, { recursive: true, force: true }));
    git(root, "init", "-q", "-b", "main");
    commitFiles(root, { "pnpm-lock.yaml": lock("a@1.0.0", "b@1.0.0") }, "M");
    const mergeBase = git(root, "rev-parse", "HEAD");
    git(root, "checkout", "-q", "-b", "upstream");
    commitFiles(root, { "pnpm-lock.yaml": lock("a@1.0.0", "b@1.2.0") }, "theirs");
    const theirs = git(root, "rev-parse", "HEAD");
    git(root, "checkout", "-q", "main");
    commitFiles(root, { "pnpm-lock.yaml": lock("a@1.0.0", "b@1.1.0") }, "ours");
    const ours = git(root, "rev-parse", "HEAD");
    const merged = NodeChildProcess.spawnSync("git", ["merge", "-q", "upstream"], { cwd: root });
    expect(merged.status).not.toBe(0);
    expect(() => lockfileCheck(root)).toThrow(/conflict markers/);

    NodeFS.writeFileSync(NodePath.join(root, "pnpm-lock.yaml"), lock("a@1.0.0", "b@1.1.0"));
    expect(lockfileCheck(root)).toEqual({
      ours,
      theirs,
      mergeBase,
      added: [],
      reverted: [{ id: "b@1.2.0", side: "theirs", result: ["b@1.1.0"] }],
      allowed: [],
      dropped: [],
      mismatched: [],
    });

    NodeFS.writeFileSync(NodePath.join(root, "pnpm-lock.yaml"), lock("a@1.0.0", "b@1.2.0"));
    git(root, "commit", "-q", "-a", "--no-edit");
    expect(lockfileCheck(root)).toMatchObject({ ours, theirs, mergeBase, reverted: [] });
    expect(lockfileCheck(root).dropped).toEqual([
      { id: "b@1.1.0", side: "ours", result: ["b@1.2.0"] },
    ]);

    const merge = git(root, "rev-parse", "HEAD");
    commitFiles(root, { "other.txt": "x\n" }, "after");
    expect(() => lockfileCheck(root)).toThrow(
      /while a merge is in progress or while HEAD is its merge commit/,
    );
    // A resumed branch names its upstream merge, with the run's own commits on top.
    expect(lockfileCheck(root, merge)).toMatchObject({ ours, theirs, mergeBase, reverted: [] });
    expect(() => lockfileCheck(root, ours)).toThrow(`${ours} is not a merge commit.`);

    // When a resumed branch also merges a moved main that locked a newer fix, checking only the
    // upstream merge misses a downgrade of main's fix; checking the main merge catches it.
    git(root, "branch", "moved-main", ours);
    git(root, "switch", "-q", "moved-main");
    commitFiles(root, { "pnpm-lock.yaml": lock("a@1.0.1", "b@1.1.0") }, "main security fix");
    git(root, "switch", "-q", "main");
    git(root, "merge", "-q", "--no-ff", "-s", "ours", "moved-main");
    const mainMerge = git(root, "rev-parse", "HEAD");
    expect(lockfileCheck(root, merge).reverted).toEqual([]);
    expect(lockfileCheck(root).reverted).toEqual([
      { id: "a@1.0.1", side: "theirs", result: ["a@1.0.0"] },
    ]);
    commitFiles(root, { "after-main.txt": "y\n" }, "commit on top of main merge");
    expect(lockfileCheck(root, mainMerge).reverted).toEqual([
      { id: "a@1.0.1", side: "theirs", result: ["a@1.0.0"] },
    ]);
  });

  it("reads parent blobs over 1 MiB through the CLI", () => {
    const repo = fixture({ upToDate: true });
    const padding =
      "# Padding keeps this parent lockfile over Git's default capture limit.\n".repeat(16_000);
    const graph = (version: string) =>
      padding +
      lock(`a@${version}`) +
      `importers:\n  .:\n    dependencies:\n      a: {specifier: ^1.0.0, version: ${version}}\n`;
    commitFiles(repo.sync, { "pnpm-lock.yaml": graph("1.0.0") }, "base");
    git(repo.sync, "branch", "upstream-fixture");
    commitFiles(repo.sync, { "pnpm-lock.yaml": graph("1.1.0") }, "fork");
    git(repo.sync, "switch", "-q", "upstream-fixture");
    commitFiles(
      repo.sync,
      { "pnpm-lock.yaml": graph("1.0.0"), "other.txt": "upstream\n" },
      "upstream",
    );
    git(repo.sync, "switch", "-q", "sync/upstream-x");
    git(repo.sync, "merge", "-q", "--no-ff", "-s", "ours", "upstream-fixture");
    NodeFS.writeFileSync(NodePath.join(repo.sync, "pnpm-lock.yaml"), graph("1.0.0"));
    const cli = NodePath.resolve(import.meta.dirname, "../upstream-sync.ts");
    const rollback = {
      edge: "importer . > a",
      side: "ours",
      from: "1.1.0",
      to: "1.0.0",
      hold: 1234,
    };
    const unexplained = NodeChildProcess.spawnSync(process.execPath, [cli, "lockfile"], {
      cwd: repo.sync,
      encoding: "utf8",
    });
    expect(unexplained.status).toBe(1);
    expect(JSON.parse(unexplained.stdout).reverted).toEqual([
      {
        id: "a@1.1.0",
        edge: rollback.edge,
        side: rollback.side,
        from: rollback.from,
        to: rollback.to,
      },
    ]);
    const result = NodeChildProcess.spawnSync(
      process.execPath,
      [cli, "lockfile", "--allow", JSON.stringify(rollback)],
      { cwd: repo.sync, encoding: "utf8" },
    );
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      reverted: [],
      added: [],
      allowed: [{ id: "a@1.1.0", ...rollback }],
    });
  });

  it("checks the same importer when upstream renames its workspace", () => {
    const repo = fixture({ upToDate: true });
    const manifest = '{"name":"workspace"}';
    const graph = (importer: string, version: string) =>
      lock("a@1.0.0", "a@1.0.1") +
      `importers:\n  ${importer}:\n    dependencies:\n      a: {specifier: ^1.0.0, version: ${version}}\n`;
    commitFiles(
      repo.sync,
      { "pnpm-lock.yaml": graph("apps/old", "1.0.0"), "apps/old/package.json": manifest },
      "base",
    );
    git(repo.sync, "branch", "upstream-fixture");
    commitFiles(repo.sync, { "pnpm-lock.yaml": graph("apps/old", "1.0.1") }, "fix a");
    git(repo.sync, "switch", "-q", "upstream-fixture");
    NodeFS.mkdirSync(NodePath.join(repo.sync, "apps/new"));
    git(repo.sync, "mv", "apps/old/package.json", "apps/new/package.json");
    commitFiles(repo.sync, { "pnpm-lock.yaml": graph("apps/new", "1.0.0") }, "rename workspace");
    git(repo.sync, "merge", "-q", "--no-ff", "-s", "ours", "sync/upstream-x");
    expect(lockfileCheck(repo.sync).reverted).toEqual([
      {
        id: "a@1.0.1",
        side: "theirs",
        edge: "importer apps/old -> importer apps/new > a",
        from: "1.0.1",
        to: "1.0.0",
      },
    ]);
  });
});

it("requires a trusted checkout and an install-input review for every held sync", () => {
  const prompt = NodeFS.readFileSync(
    new URL("../../automations/upstream-sync.md", import.meta.url),
    "utf8",
  );
  const resume = prompt.slice(
    prompt.indexOf("\n3. In the worktree"),
    prompt.indexOf("\n4. Resolve"),
  );
  const installReview = prompt.slice(
    prompt.indexOf("3. Before the first install"),
    prompt.indexOf("4. Keep git's merged"),
  );
  const accounting = prompt.slice(
    prompt.indexOf("5. Account for the lockfile"),
    prompt.indexOf("6. Last, after the final resolution"),
  );
  const launch = prompt.split("\n").find((line) => line.includes("t3_thread_launch"));
  expect(launch).toContain(
    '`workspaceStrategy: {type: "worktree", baseRef: "<trusted fork base>"}`',
  );
  expect(launch).toContain("before checking out the held tip");
  expect(installReview).toContain("':(glob).pnpmfile.*'");
  expect(resume).toMatch(/every held sync.*before its first install/i);
  expect(resume).toContain("sub-steps 3 to 6");
  expect(resume).toMatch(/both merges.*newest main merge.*upstream merge/i);
  expect(resume).toContain("--allow");
  expect(accounting).toMatch(/both checks.*newest main merge.*upstream merge/i);
  expect(accounting).toContain("--allow");
  expect(accounting).toMatch(/without `--allow` first/i);
});

function launchesWithoutQuotaAwareAuto(prompt: string) {
  const quotaAwareAuto = /\bauto`?:\s*`?\{\s*"?quotaAware"?:\s*true\s*[,}]/;
  return prompt.split(/\r?\n/).flatMap((line, index) => {
    const calls = line
      .replace(/`select:[^`]*`/g, "")
      .split(/(?<![A-Za-z0-9])(?:mcp__[\w-]+__)?t3_thread_launch\b/)
      .slice(1);
    return calls.some((call) => !quotaAwareAuto.test(call)) ? [index + 1] : [];
  });
}

it("detects scheduled launches missing quota-aware Auto alongside valid calls", () => {
  const prompt = [
    'Call `t3_thread_launch` with `auto: {"quotaAware": true}`.',
    "Load `select:t3_thread_launch`.",
    "Call `t3_thread_launch`.",
    'Call `t3_thread_launch` with `auto: {"quotaAware": false}`.',
    'Call `t3_thread_launch`, then call `t3_thread_launch` with `auto: {"quotaAware": true}`.',
  ].join("\n");
  expect(launchesWithoutQuotaAwareAuto(prompt)).toEqual([3, 4, 5]);
});

it("detects prefixed scheduled launches missing quota-aware Auto", () => {
  expect(launchesWithoutQuotaAwareAuto("Call `mcp__t3-code__t3_thread_launch`.")).toEqual([1]);
});

it("accepts quota-aware Auto alongside launch options", () => {
  const prompt = 'Call `t3_thread_launch` with `auto: {"quotaAware": true, "options": []}`.';
  expect(launchesWithoutQuotaAwareAuto(prompt)).toEqual([]);
});

it("requires quota-aware Auto in all scheduled prompt launch instructions", () => {
  const root = new URL("../../", import.meta.url);
  const paths = new Set([
    ...NodeFS.globSync("automations/**/*.md", { cwd: root }).map((path) =>
      path.replaceAll("\\", "/"),
    ),
    ...Object.values(machineConfig.scheduled_tasks).map(({ prompt }) => prompt),
  ]);
  const missing = [...paths].sort().flatMap((path) => {
    const prompt = NodeFS.readFileSync(new URL(path, root), "utf8");
    return launchesWithoutQuotaAwareAuto(prompt).map((line) => `${path}:${line}`);
  });
  expect(missing).toEqual([]);
});
