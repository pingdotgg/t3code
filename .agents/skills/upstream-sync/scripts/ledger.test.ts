// @effect-diagnostics nodeBuiltinImport:off - drives real git in throwaway repositories.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import {
  classifySubject,
  draftLedger,
  type Ledger,
  LedgerInputError,
  parseLedger,
  renderLedger,
  RevertConflictError,
  revertSkipped,
} from "./ledger.ts";

const DATE = "2026-11-28";
const SCRIPT = NodePath.join(import.meta.dirname, "ledger.ts");
const LEDGER_DIR = ".agents/skills/upstream-sync/ledger";
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const IDENTITY = [
  "-c",
  "user.name=Test",
  "-c",
  "user.email=test@example.com",
  "-c",
  "commit.gpgsign=false",
];
const TOOLBAR = "a\nb\nc\nd\ne\nf\ng\nh\n";
const HEADERS = "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n";

function createRepo() {
  const dir = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "upstream-sync-")),
  );
  const run = (...args: Array<string>) =>
    NodeChildProcess.spawnSync("git", [...IDENTITY, ...args], {
      cwd: dir,
      encoding: "utf8",
      env: GIT_ENV,
    });
  const git = (...args: Array<string>) => {
    const result = run(...args);
    if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
    return result.stdout.trim();
  };
  const write = (file: string, content: string) => {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(dir, file)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(dir, file), content);
  };
  const commit = (subject: string, files: Record<string, string>) => {
    for (const [file, content] of Object.entries(files)) write(file, content);
    git("add", "-A");
    git("commit", "-m", subject);
    return git("rev-parse", "HEAD");
  };
  const remove = () => NodeFS.rmSync(dir, { recursive: true, force: true });
  try {
    git("init", "-b", "upstream");
    // The module under test runs git with the caller's config, so its commits need repo-local settings.
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    git("config", "commit.gpgsign", "false");
    git("config", "core.hooksPath", NodePath.join(dir, ".git", "no-hooks"));
  } catch (error) {
    remove();
    throw error;
  }
  return { dir, run, git, write, commit, [Symbol.dispose]: remove };
}

function createFixture() {
  const repo = createRepo();
  const base = repo.commit("chore: initial import", {
    "web/toolbar.txt": TOOLBAR,
    "server/headers.txt": HEADERS,
    "docs/setup.md": "setup\n",
  });
  const upstream = {
    toolbar: repo.commit("fix(web): keep the toolbar steady (#101)", {
      "web/toolbar.txt": TOOLBAR.replace("b\n", "b upstream\n"),
    }),
    status: repo.commit("feat(server): add a status endpoint (#102)", {
      "server/status.txt": "ok\n",
    }),
    release: repo.commit("chore(release): prepare v1.2.3", { "version.txt": "1.2.3\n" }),
    headers: repo.commit("fix(server): sanitize headers against header injection (#103)", {
      "server/headers.txt": HEADERS.replace("9\n", "9 sanitized\n"),
    }),
    docs: repo.commit("docs: explain setup (#104)", { "docs/setup.md": "setup with acme\n" }),
    docsAgain: repo.commit("docs: expand setup (#105)", {
      "docs/setup.md": "setup with acme, step by step\n",
    }),
  };
  repo.git("switch", "-c", "fork", base);
  const fork = repo.commit("feat: acme fork changes", {
    "web/toolbar.txt": TOOLBAR.replace("b\n", "b fork\n"),
    "server/headers.txt": HEADERS.replace("1\n", "1 fork\n"),
  });
  return { ...repo, base, upstream, fork };
}

type Fixture = ReturnType<typeof createFixture>;

function mergeUpstream(fixture: Fixture): string {
  expect(fixture.run("merge", "--no-ff", "--no-edit", "upstream").status).toBe(1);
  fixture.write("web/toolbar.txt", TOOLBAR.replace("b\n", "b fork and upstream\n"));
  fixture.git("add", "web/toolbar.txt");
  fixture.git("commit", "--no-edit");
  return fixture.git("rev-parse", "HEAD");
}

function draft(fixture: Fixture): Ledger {
  const ledger = draftLedger({ cwd: fixture.dir, into: "fork", upstream: "upstream", date: DATE });
  if (ledger === null) throw new Error("expected upstream commits to draft");
  return ledger;
}

function writeLedger(fixture: Fixture, ledger: Ledger, skips: Record<string, string>): string {
  const rows = ledger.rows.map((row) =>
    row.commit in skips ? { ...row, decision: "skip" as const, reason: skips[row.commit]! } : row,
  );
  const file = NodePath.join(fixture.dir, LEDGER_DIR, `${DATE}.md`);
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  NodeFS.writeFileSync(file, renderLedger({ ...ledger, rows }));
  return file;
}

function thrown(run: () => unknown): Error {
  try {
    run();
  } catch (error) {
    if (error instanceof Error) return error;
    throw error;
  }
  throw new Error("expected a throw");
}

describe("classifySubject", () => {
  it.each([
    ["feat(web): add a toolbar (#12)", 12, "feature"],
    ["feat!: drop the legacy api (#21)", 21, "feature"],
    ["fix(server): handle empty input (#13)", 13, "bugfix"],
    ["perf: render long lists faster (#14)", 14, "bugfix"],
    ["revert: undo the toolbar change (#15)", 15, "bugfix"],
    ["docs: explain setup (#16)", 16, "maintenance"],
    ["chore(release): prepare v1.2.3", null, "maintenance"],
    ["Update dependencies", null, "maintenance"],
    ["refactor: rename the securityContext helper (#20)", 20, "maintenance"],
    ["fix(web): escape output to prevent XSS (#17)", 17, "security"],
    ["fix(server): sanitize headers against header injection (#103)", 103, "security"],
    ["feat(security): add an audit log (#18)", 18, "security"],
    ["chore: bump acme-lib for CVE-2026-12345 (#19)", 19, "security"],
    ["fix: patch GHSA-abcd-efgh-ijkl (#22)", 22, "security"],
    ["fix: close a vulnerability in uploads (#23)", 23, "security"],
    ["fix: require a CSRF token (#24)", 24, "security"],
  ] as const)("%s", (subject, pr, tag) => {
    expect(classifySubject(subject)).toEqual({ pr, tag });
  });
});

describe("draftLedger", () => {
  it("lists upstream commits oldest first with tags and RuCode flags, then nothing once merged", () => {
    using fixture = createFixture();
    const { upstream } = fixture;
    const take = { decision: "take", reason: "" } as const;

    expect(draft(fixture)).toEqual({
      date: DATE,
      upstreamSha: upstream.docsAgain,
      intoRef: "fork",
      intoSha: fixture.fork,
      sinceSha: fixture.base,
      rows: [
        {
          pr: 101,
          commit: upstream.toolbar,
          tag: "bugfix",
          rucode: "conflict",
          ...take,
          title: "fix(web): keep the toolbar steady (#101)",
        },
        {
          pr: 102,
          commit: upstream.status,
          tag: "feature",
          rucode: "",
          ...take,
          title: "feat(server): add a status endpoint (#102)",
        },
        {
          pr: null,
          commit: upstream.release,
          tag: "maintenance",
          rucode: "",
          ...take,
          title: "chore(release): prepare v1.2.3",
        },
        {
          pr: 103,
          commit: upstream.headers,
          tag: "security",
          rucode: "overlap",
          ...take,
          title: "fix(server): sanitize headers against header injection (#103)",
        },
        {
          pr: 104,
          commit: upstream.docs,
          tag: "maintenance",
          rucode: "",
          ...take,
          title: "docs: explain setup (#104)",
        },
        {
          pr: 105,
          commit: upstream.docsAgain,
          tag: "maintenance",
          rucode: "",
          ...take,
          title: "docs: expand setup (#105)",
        },
      ],
    });

    mergeUpstream(fixture);
    expect(
      draftLedger({ cwd: fixture.dir, into: "HEAD", upstream: "upstream", date: DATE }),
    ).toBeNull();
  });
});

describe("renderLedger and parseLedger", () => {
  const ledger: Ledger = {
    date: DATE,
    upstreamSha: "a".repeat(40),
    intoRef: "origin/main",
    intoSha: "b".repeat(40),
    sinceSha: "c".repeat(40),
    rows: [
      {
        pr: 43837,
        commit: "d".repeat(40),
        tag: "bugfix",
        rucode: "conflict",
        decision: "take",
        reason: "",
        title: "fix(web): keep the toolbar steady (#43837)",
      },
      {
        pr: null,
        commit: "e".repeat(40),
        tag: "maintenance",
        rucode: "",
        decision: "skip",
        reason: "pipes | stay \\| literal",
        title: "chore: a | b",
      },
    ],
  };
  const text = [
    "# Upstream sync 2026-11-28",
    "",
    `- Upstream: pingdotgg/t3code main at ${"a".repeat(40)}`,
    `- Into: origin/main at ${"b".repeat(40)}`,
    `- Since: ${"c".repeat(40)}`,
    "- Commits: 2 (security 0, bugfix 1, feature 0, maintenance 1); conflict 1, overlap 0",
    "",
    "| PR | Commit | Tag | RuCode | Decision | Reason | Title |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    `| #43837 | ${"d".repeat(40)} | bugfix | conflict | take |  | fix(web): keep the toolbar steady (#43837) |`,
    `| - | ${"e".repeat(40)} | maintenance |  | skip | pipes \\| stay \\\\| literal | chore: a \\| b |`,
    "",
  ].join("\n");

  it("renders the documented shape and parses it back unchanged", () => {
    expect(renderLedger(ledger)).toBe(text);
    expect(parseLedger(text)).toEqual(ledger);
  });

  it("rejects a row with an unknown decision, naming its line", () => {
    const error = thrown(() => parseLedger(text.replace("| take |", "| maybe |")));
    expect(error).toBeInstanceOf(LedgerInputError);
    expect(error.message).toMatch(/line 10\b.*"maybe"/);
  });
});

describe("revertSkipped", () => {
  it("refuses before any commit when upstream is unmerged, a skip has no reason, or the tree is dirty", () => {
    using fixture = createFixture();
    const ledger = draft(fixture);
    const cwd = fixture.dir;
    const skip = (reason: string) =>
      writeLedger(fixture, ledger, { [fixture.upstream.status]: reason });

    const unmerged = thrown(() => revertSkipped({ cwd, ledgerPath: skip("not needed") }));
    expect(unmerged).toBeInstanceOf(LedgerInputError);
    expect(unmerged.message).toMatch(/not merged into HEAD/);
    expect(fixture.git("rev-parse", "HEAD")).toBe(fixture.fork);

    const merged = mergeUpstream(fixture);
    const noReason = thrown(() => revertSkipped({ cwd, ledgerPath: skip("") }));
    expect(noReason).toBeInstanceOf(LedgerInputError);
    expect(noReason.message).toMatch(/#102 is marked skip without a reason/);

    fixture.write("notes.txt", "work in progress\n");
    const dirty = thrown(() => revertSkipped({ cwd, ledgerPath: skip("not needed") }));
    expect(dirty).toBeInstanceOf(LedgerInputError);
    expect(dirty.message).toMatch(/uncommitted changes[\s\S]*notes\.txt/);
    expect(fixture.git("rev-parse", "HEAD")).toBe(merged);
  });

  it("reverts skipped rows newest first with the reason and trailer, once each", () => {
    using fixture = createFixture();
    const { upstream } = fixture;
    const ledger = draft(fixture);
    const merged = mergeUpstream(fixture);
    const ledgerPath = writeLedger(fixture, ledger, {
      [upstream.status]: "the fork serves its own status | page",
      [upstream.release]: "the fork versions itself",
    });

    expect(revertSkipped({ cwd: fixture.dir, ledgerPath })).toEqual({
      reverted: 2,
      alreadyDone: 0,
      alreadyUndone: [],
    });
    expect(fixture.git("rev-list", "--count", `${merged}..HEAD`)).toBe("2");
    expect(fixture.git("log", "-1", "--format=%B", "HEAD~1")).toBe(
      `revert: skip upstream ${upstream.release.slice(0, 10)} from sync ${DATE}\n\nthe fork versions itself\n\nUpstream-Sync-Skip: ${upstream.release}`,
    );
    expect(fixture.git("log", "-1", "--format=%B", "HEAD")).toBe(
      `revert: skip upstream #102 from sync ${DATE}\n\nthe fork serves its own status | page\n\nUpstream-Sync-Skip: ${upstream.status}`,
    );
    expect(NodeFS.existsSync(NodePath.join(fixture.dir, "server/status.txt"))).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(fixture.dir, "version.txt"))).toBe(false);
    const reverted = fixture.git("rev-parse", "HEAD");

    expect(revertSkipped({ cwd: fixture.dir, ledgerPath })).toEqual({
      reverted: 0,
      alreadyDone: 2,
      alreadyUndone: [],
    });
    expect(fixture.git("rev-parse", "HEAD")).toBe(reverted);
  });

  it("stops on a conflicting revert with the commands to finish it, then counts it as done", () => {
    using fixture = createFixture();
    const ledger = draft(fixture);
    mergeUpstream(fixture);
    const ledgerPath = writeLedger(fixture, ledger, {
      [fixture.upstream.docs]: "the fork keeps its own setup guide",
    });

    const error = thrown(() => revertSkipped({ cwd: fixture.dir, ledgerPath }));
    if (!(error instanceof RevertConflictError)) throw error;
    expect(error.pr).toBe(104);
    expect(error.paths).toEqual(["docs/setup.md"]);
    expect(error.message).toContain("#104");
    expect(error.message).toContain("git add -- docs/setup.md");
    expect(error.message).toContain(`git commit -F ${error.messagePath}`);
    expect(error.message).toContain(`revert --ledger ${LEDGER_DIR}/${DATE}.md`);

    fixture.write("docs/setup.md", "setup, step by step\n");
    fixture.git("add", "docs/setup.md");
    fixture.git("commit", "-F", error.messagePath);
    expect(fixture.git("log", "-1", "--format=%B")).toContain(
      `Upstream-Sync-Skip: ${fixture.upstream.docs}`,
    );

    expect(revertSkipped({ cwd: fixture.dir, ledgerPath })).toEqual({
      reverted: 0,
      alreadyDone: 1,
      alreadyUndone: [],
    });
  });

  it("records a skip whose revert is empty instead of failing and leaving a revert in progress", () => {
    using fixture = createFixture();
    const { upstream } = fixture;
    const ledger = draft(fixture);
    mergeUpstream(fixture);
    fixture.git("rm", "server/status.txt");
    fixture.git("commit", "-m", "chore: drop the upstream status endpoint");
    const undone = fixture.git("rev-parse", "HEAD");
    const ledgerPath = writeLedger(fixture, ledger, {
      [upstream.status]: "the fork serves its own status page",
    });

    expect(revertSkipped({ cwd: fixture.dir, ledgerPath })).toEqual({
      reverted: 0,
      alreadyDone: 0,
      alreadyUndone: ["#102"],
    });
    expect(NodeFS.existsSync(NodePath.join(fixture.dir, ".git", "REVERT_HEAD"))).toBe(false);
    expect(fixture.git("rev-list", "--count", `${undone}..HEAD`)).toBe("1");
    expect(fixture.git("log", "-1", "--format=%B")).toContain("Already undone, nothing to revert.");
    expect(fixture.git("log", "-1", "--format=%B")).toContain(
      `Upstream-Sync-Skip: ${upstream.status}`,
    );
    expect(fixture.git("status", "--porcelain", "--untracked-files=no")).toBe("");

    const recorded = fixture.git("rev-parse", "HEAD");
    expect(revertSkipped({ cwd: fixture.dir, ledgerPath })).toEqual({
      reverted: 0,
      alreadyDone: 1,
      alreadyUndone: [],
    });
    expect(fixture.git("rev-parse", "HEAD")).toBe(recorded);
  });

  it("commits only the revert when the ledger is already staged", () => {
    using fixture = createFixture();
    const ledger = draft(fixture);
    mergeUpstream(fixture);
    const ledgerPath = writeLedger(fixture, ledger, { [fixture.upstream.status]: "not needed" });
    fixture.git("add", "--", ledgerPath);

    expect(revertSkipped({ cwd: fixture.dir, ledgerPath }).reverted).toBe(1);
    expect(fixture.git("show", "--name-only", "--format=", "HEAD")).toBe("server/status.txt");
    expect(fixture.git("status", "--porcelain", "--", ledgerPath)).toBe(
      `?? ${LEDGER_DIR}/${DATE}.md`,
    );
  });

  it("prints conflicted paths with non-ASCII names unquoted", () => {
    using repo = createRepo();
    const name = "docs/café.md";
    const base = repo.commit("chore: initial import", { [name]: "zero\n" });
    repo.git("switch", "-c", "fork");
    repo.git("switch", "upstream");
    const skipped = repo.commit("docs: reword the cafe page (#107)", { [name]: "two\n" });
    repo.git("switch", "fork");
    repo.git("merge", "--no-ff", "--no-edit", "upstream");
    repo.commit("docs: fork rewrites the cafe page", { [name]: "three\n" });
    const ledger = draftLedger({ cwd: repo.dir, into: base, upstream: "upstream", date: DATE });
    if (ledger === null) throw new Error("expected a ledger");
    const file = NodePath.join(repo.dir, LEDGER_DIR, `${DATE}.md`);
    NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
    const rows = ledger.rows.map((row) => ({
      ...row,
      decision: "skip" as const,
      reason: "the fork keeps its cafe page",
    }));
    NodeFS.writeFileSync(file, renderLedger({ ...ledger, rows }));
    expect(rows.map((row) => row.commit)).toEqual([skipped]);

    const error = thrown(() => revertSkipped({ cwd: repo.dir, ledgerPath: file }));
    if (!(error instanceof RevertConflictError)) throw error;
    expect(error.paths).toEqual([name]);
    expect(error.message).toContain(`git add -- '${name}'`);
  });
});

describe("ledger CLI", () => {
  it("drafts once, refuses to overwrite or take unknown input, and reports up to date after the merge", () => {
    using fixture = createFixture();
    const run = (...args: Array<string>) =>
      NodeChildProcess.spawnSync(process.execPath, [SCRIPT, ...args], {
        cwd: fixture.dir,
        encoding: "utf8",
        env: GIT_ENV,
      });
    const draftArgs = ["draft", "--into", "fork", "--upstream", "upstream", "--date", DATE];
    const ledgerPath = NodePath.join(fixture.dir, LEDGER_DIR, `${DATE}.md`);

    const first = run(...draftArgs);
    expect(first.status).toBe(0);
    expect(first.stdout).toContain(
      "Commits: 6 (security 1, bugfix 1, feature 1, maintenance 3); conflict 1, overlap 1",
    );
    const written = NodeFS.readFileSync(ledgerPath, "utf8");
    expect(parseLedger(written).rows.map((row) => row.commit)).toEqual(
      Object.values(fixture.upstream),
    );

    expect(run(...draftArgs).status).toBe(2);
    expect(NodeFS.readFileSync(ledgerPath, "utf8")).toBe(written);
    const bogus = run(
      "draft",
      "--into",
      "fork",
      "--upstream",
      "upstream",
      "--date",
      "2026-11-30",
      "--bogus",
    );
    expect(bogus.status).toBe(2);
    expect(bogus.stderr).toContain("--bogus");
    expect(run("frobnicate").status).toBe(2);

    mergeUpstream(fixture);
    const upToDate = run(
      "draft",
      "--into",
      "HEAD",
      "--upstream",
      "upstream",
      "--date",
      "2026-11-29",
    );
    expect(upToDate.status).toBe(0);
    expect(upToDate.stdout).toContain("already up to date");
    expect(NodeFS.existsSync(NodePath.join(fixture.dir, LEDGER_DIR, "2026-11-29.md"))).toBe(false);
  });
});
