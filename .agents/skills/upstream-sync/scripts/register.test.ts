// @effect-diagnostics nodeBuiltinImport:off - drives real git in throwaway repositories.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import {
  diffPaths,
  forkChangedPaths,
  GitCommandError,
  owningRow,
  parseRegister,
  RegisterInputError,
  type RegisterRow,
  unregisteredPaths,
} from "./register.ts";

const SCRIPT = NodePath.join(import.meta.dirname, "register.ts");
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const TOOLBAR = "a\nb\nc\nd\ne\nf\ng\nh\n";
const HEADER =
  "| Feature | Why | Paths | Upstream counterpart | Decision | Date | Upstream commit |";
const DIVIDER = "| --- | --- | --- | --- | --- | --- | --- |";

function createRepo() {
  const dir = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "register-")));
  const git = (...args: Array<string>) => {
    const result = NodeChildProcess.spawnSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      env: GIT_ENV,
    });
    if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
    return result.stdout.trim();
  };
  const write = (file: string, content: string | Uint8Array) => {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(dir, file)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(dir, file), content);
  };
  const commit = (subject: string, files: Record<string, string | Uint8Array>) => {
    for (const [file, content] of Object.entries(files)) write(file, content);
    git("add", "-A");
    git("commit", "-m", subject);
    return git("rev-parse", "HEAD");
  };
  const remove = () => NodeFS.rmSync(dir, { recursive: true, force: true });
  try {
    git("init", "-b", "upstream");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    git("config", "commit.gpgsign", "false");
    git("config", "core.hooksPath", NodePath.join(dir, ".git", "no-hooks"));
  } catch (error) {
    remove();
    throw error;
  }
  return { dir, git, write, commit, [Symbol.dispose]: remove };
}

// Added files get distinct content: identical content lets git pair a deletion with an add as a rename and merge cleanly.
function createFixture() {
  const repo = createRepo();
  repo.commit("chore: initial import", {
    "web/toolbar.txt": TOOLBAR,
    "server/stray.txt": "one\n",
    "server/gone.ts": "export {};\n",
    "misc/shared.txt": "m\n",
    "legacy/rename-conflict.md": "Welcome to T3 Code\n",
    "legacy/rename-only.md": "Welcome to T3 Code\n",
    "legacy/rename-extra.md": "Welcome to T3 Code\nbody\n",
    "blob/bytes.bin": new Uint8Array([0x80, 0x41]),
    ".repos/effect/README.md": "effect\n",
    "core/untouched.ts": "export {};\n",
  });
  repo.git("branch", "fork");
  repo.commit("fix(web): keep the toolbar steady (#101)", {
    "web/toolbar.txt": TOOLBAR.replace("b\n", "b upstream\n"),
  });
  repo.commit("feat(server): touch two server files (#102)", {
    "server/stray.txt": "one upstream\n",
    "server/gone.ts": "export {};\n// upstream\n",
  });
  repo.commit("docs: welcome (#103)", { "legacy/rename-conflict.md": "Welcome to T3 Code now\n" });
  repo.commit("chore: unrelated (#104)", { "core/other.ts": "export {};\n" });
  repo.commit("fix(web): toolbar again (#105)", {
    "web/toolbar.txt": TOOLBAR.replace("b\n", "b upstream\n").replace("g\n", "g upstream\n"),
  });
  repo.commit("feat: shared (#106)", { "misc/shared.txt": "m upstream\n" });

  repo.git("switch", "fork");
  repo.write("web/toolbar.txt", TOOLBAR.replace("b\n", "b fork\n"));
  repo.write("server/stray.txt", "one fork\n");
  NodeFS.rmSync(NodePath.join(repo.dir, "server/gone.ts"));
  repo.write("misc/shared.txt", "m fork\n");
  repo.write("legacy/rename-conflict.md", "Welcome to RuCode\n");
  repo.write("legacy/rename-only.md", "Welcome to RuCode\n");
  repo.write("legacy/rename-extra.md", "Welcome to RuCode\nbody\nextra\n");
  repo.write("blob/bytes.bin", new Uint8Array([0x81, 0x41]));
  repo.write(".repos/effect/README.md", "effect fork\n");
  repo.write(".repos/new/x.ts", "export const vendored = true;\n");
  repo.write("apps/mobile/new.ts", "export const mobile = 1;\n");
  repo.write("apps/web/src/feature/deep/a.ts", "export const deep = 2;\n");
  repo.git("add", "-A");
  repo.git("commit", "-m", "feat: fork changes");
  return repo;
}

type Fixture = ReturnType<typeof createFixture>;

const ALL_FORK_CHANGED = [
  "apps/mobile/new.ts",
  "apps/web/src/feature/deep/a.ts",
  "blob/bytes.bin",
  "legacy/rename-extra.md",
  "misc/shared.txt",
  "server/gone.ts",
  "server/stray.txt",
  "web/toolbar.txt",
];

function row(feature: string, paths: ReadonlyArray<string>, decision = "keep ours"): string {
  return `| ${feature} | a reason | ${paths.map((path) => `\`${path}\``).join("<br>")} | an upstream feature | ${decision} | 2026-11-28 | - |`;
}

function registerText(...rows: ReadonlyArray<string>): string {
  return ["# Features", "", HEADER, DIVIDER, ...rows, ""].join("\n");
}

const WEB = row("Web", ["web/**", "apps/web/**"]);
const SERVER = row("Server", ["server/**"]);
const MOBILE = row("Mobile", ["apps/mobile/**"]);
const REST = row("Rest", ["blob/**", "legacy/**"]);
const MISC = row("Misc", ["misc/**"]);

function cli(fixture: Fixture, args: ReadonlyArray<string>, cwd = fixture.dir) {
  const result = NodeChildProcess.spawnSync("node", [SCRIPT, ...args], {
    cwd,
    encoding: "utf8",
    env: GIT_ENV,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function withRegister(fixture: Fixture, text: string): string {
  const file = NodePath.join(fixture.dir, "docs/operations/rucode-features.md");
  fixture.write("docs/operations/rucode-features.md", text);
  return file;
}

function outputLines(stdout: string): Array<string> {
  return stdout.split("\n").filter((line) => line.length > 0);
}

function sectionOf(stdout: string, title: string): Array<string> {
  const section = stdout.split("\n## ").find((part) => part.startsWith(title));
  if (section === undefined) throw new Error(`no section "${title}" in:\n${stdout}`);
  return outputLines(section).slice(1);
}

function parseError(text: string): Error {
  try {
    parseRegister(text);
  } catch (error) {
    if (error instanceof Error) return error;
    throw error;
  }
  throw new Error("expected a throw");
}

describe("diffPaths", () => {
  it("lists added, deleted and modified paths between the supplied commits", () => {
    using repo = createRepo();
    repo.commit("initial import", { "modified.md": "initial\n" });
    const from = repo.commit("start of range", {
      "deleted.txt": "delete me\n",
      "before.txt": "keep this content under a new path\n",
    });
    repo.git("rm", "deleted.txt");
    repo.git("mv", "before.txt", "after.txt");
    const to = repo.commit("end of range", {
      "added.txt": "new content\n",
      "modified.md": "edited\n",
    });
    repo.commit("after the range", { "later.txt": "later\n" });

    const result = diffPaths({ cwd: repo.dir, from, to });
    expect(result.changed.toSorted()).toEqual([
      "added.txt",
      "after.txt",
      "before.txt",
      "deleted.txt",
      "modified.md",
    ]);
    expect(result.renameOnly).toEqual(new Set());
  });

  it("excludes vendored paths while keeping paths with a similar prefix", () => {
    using repo = createRepo();
    const from = repo.commit("start of range", {
      ".repos/removed.txt": "removed later\n",
      ".repos/updated.md": "Welcome to T3 Code\n",
    });
    repo.git("rm", ".repos/removed.txt");
    const to = repo.commit("end of range", {
      ".repos/added.txt": "new vendored content\n",
      ".repos/updated.md": "Welcome to RuCode\n",
      ".repos-notes.md": "new fork content\n",
    });

    const result = diffPaths({ cwd: repo.dir, from, to });
    expect(result.changed).toEqual([".repos-notes.md"]);
    expect(result.renameOnly).toEqual(new Set());
  });

  it("classifies only the forward identity rewrite as rename-only using the supplied blobs", () => {
    using repo = createRepo();
    repo.commit("initial import", { "welcome.md": "Earlier wording\n" });
    const from = repo.commit("start of range", { "welcome.md": "Welcome to T3 Code\n" });
    const to = repo.commit("end of range", { "welcome.md": "Welcome to RuCode\n" });
    repo.commit("after the range", { "welcome.md": "Welcome to RuCode\nExtra text\n" });

    expect(diffPaths({ cwd: repo.dir, from, to })).toEqual({
      changed: [],
      renameOnly: new Set(["welcome.md"]),
    });
    expect(diffPaths({ cwd: repo.dir, from: to, to: from })).toEqual({
      changed: ["welcome.md"],
      renameOnly: new Set(),
    });
  });

  it("returns empty collections for identical commits", () => {
    using repo = createRepo();
    const commit = repo.commit("initial import", { "welcome.md": "Welcome to T3 Code\n" });
    expect(diffPaths({ cwd: repo.dir, from: commit, to: commit })).toEqual({
      changed: [],
      renameOnly: new Set(),
    });
  });

  it.each([
    ["missing-commit", "HEAD"],
    ["HEAD", "missing-commit"],
    ["", "HEAD"],
    ["HEAD", ""],
  ])("reports a git failure for the invalid range %j to %j", (from, to) => {
    using repo = createRepo();
    repo.commit("initial import", { "tracked.txt": "tracked content\n" });
    expect(() => diffPaths({ cwd: repo.dir, from, to })).toThrow(GitCommandError);
  });
});

describe("owningRow", () => {
  it("prefers a matching keep ours row to an earlier adopt theirs row", () => {
    const rows = parseRegister(
      registerText(
        row("Adopt web", ["web/**"], "adopt theirs"),
        row("Keep toolbar", ["web/*.txt"]),
      ),
    );
    expect(owningRow(rows, "web/toolbar.txt")).toBe(rows[1]);
  });
});

describe("forkChangedPaths", () => {
  it("lists added, deleted and really-modified paths, and leaves out rename-only and vendored ones", () => {
    using fixture = createFixture();
    const paths = forkChangedPaths({ cwd: fixture.dir, upstream: "upstream" });
    expect(paths.toSorted()).toEqual(ALL_FORK_CHANGED);
  });

  it("measures from the upstream commit already merged, not from the original fork point", () => {
    using repo = createRepo();
    repo.commit("chore: initial import", { "a.txt": "a\n" });
    repo.git("branch", "fork");
    repo.commit("feat: status (#1)", { "status.txt": "ok\n" });
    repo.git("switch", "fork");
    repo.commit("feat: fork work", { "fork.txt": "fork\n" });
    expect(forkChangedPaths({ cwd: repo.dir, upstream: "upstream" })).toEqual(["fork.txt"]);

    repo.git("merge", "--no-ff", "--no-edit", "upstream");
    expect(forkChangedPaths({ cwd: repo.dir, upstream: "upstream" })).toEqual(["fork.txt"]);

    repo.commit("feat: later fork work", { "later.ts": "export {};\n" });
    expect(forkChangedPaths({ cwd: repo.dir, upstream: "upstream" }).toSorted()).toEqual([
      "fork.txt",
      "later.ts",
    ]);
  });

  it("keeps a file whose only change is the executable bit", () => {
    using repo = createRepo();
    repo.commit("chore: initial import", { "scripts/run.sh": "#!/bin/sh\n" });
    repo.git("branch", "fork");
    repo.git("switch", "fork");
    NodeFS.chmodSync(NodePath.join(repo.dir, "scripts/run.sh"), 0o755);
    repo.git("add", "-A");
    repo.git("commit", "-m", "chore: make the script executable");
    expect(forkChangedPaths({ cwd: repo.dir, upstream: "upstream" })).toEqual(["scripts/run.sh"]);
  });

  it("keeps a file the rebrand never rewrites even when only the product name differs", () => {
    using repo = createRepo();
    repo.commit("chore: initial import", { ".github/notes.md": "Welcome to T3 Code\n" });
    repo.git("branch", "fork");
    repo.git("switch", "fork");
    repo.commit("docs: rename in a path the rebrand skips", {
      ".github/notes.md": "Welcome to RuCode\n",
    });
    expect(forkChangedPaths({ cwd: repo.dir, upstream: "upstream" })).toEqual([".github/notes.md"]);
  });
});

describe("unregisteredPaths", () => {
  const rows = parseRegister(
    registerText(
      row("Web", ["apps/web/**", "docs/*.md"]),
      row("Config", ["package.json", ".agents/**"]),
    ),
  );

  it.each([
    ["apps/web/src/a.ts", true],
    ["apps/web", false],
    ["apps/mobile/a.ts", false],
    ["docs/setup.md", true],
    ["docs/deep/setup.md", false],
    ["package.json", true],
    ["apps/web/package.json", true],
    ["packages/x/package.json", false],
    [".agents/skills/x/SKILL.md", true],
  ])("%s is registered: %s", (path, registered) => {
    expect(unregisteredPaths(rows, [path])).toEqual(registered ? [] : [path]);
  });

  it("keeps input order and returns nothing for no paths", () => {
    expect(unregisteredPaths(rows, ["z.ts", "apps/web/a.ts", "a.ts"])).toEqual(["z.ts", "a.ts"]);
    expect(unregisteredPaths(rows, [])).toEqual([]);
  });

  it("matches a path covered only by a row's second glob", () => {
    expect(unregisteredPaths(rows, ["docs/setup.md"])).toEqual([]);
  });

  describe("dotfiles", () => {
    it.each([
      [".gitignore", ".gitignore"],
      [".gitignore", ".*"],
      ["docs/.hidden", "docs/.hidden"],
      ["docs/.hidden", "docs/.*"],
    ])("%s is registered by the explicit glob %s", (path, glob) => {
      const dotRows = parseRegister(registerText(row("Dot", [glob])));
      expect(unregisteredPaths(dotRows, [path])).toEqual([]);
    });

    it.each([
      [".gitignore", "*"],
      [".gitignore", "**"],
      ["docs/.hidden", "docs/**"],
      ["docs/.hidden", "docs/*"],
    ])("%s is not registered by the wildcard glob %s", (path, glob) => {
      const wildRows = parseRegister(registerText(row("Wild", [glob])));
      expect(unregisteredPaths(wildRows, [path])).toEqual([path]);
    });
  });
});

describe("parseRegister", () => {
  it("reads every cell, every backticked glob, escaped pipes and the three decisions", () => {
    const rows = parseRegister(
      [
        "Intro text with a | pipe that is not a table.",
        "",
        HEADER,
        DIVIDER,
        "| Review comments | keeps \\| in text | `apps/web/a/**`<br>`packages/x/*.ts` | review panel | adopt theirs, rebuild ours | 2026-11-28 | 0123abc |",
        "| Search | why | `apps/search/**` | - | adopt theirs | 2026-02-28 | 0123456789abcdef0123456789abcdef01234567 |",
        "| Home | why | `home/**` | - | keep ours | 2024-02-29 | - |",
        "",
        "Text after the table, | with | pipes |",
      ].join("\n"),
    );
    expect(rows).toEqual([
      {
        feature: "Review comments",
        why: "keeps | in text",
        paths: ["apps/web/a/**", "packages/x/*.ts"],
        counterpart: "review panel",
        decision: "adopt theirs, rebuild ours",
        date: "2026-11-28",
        upstreamCommit: "0123abc",
      },
      {
        feature: "Search",
        why: "why",
        paths: ["apps/search/**"],
        counterpart: "-",
        decision: "adopt theirs",
        date: "2026-02-28",
        upstreamCommit: "0123456789abcdef0123456789abcdef01234567",
      },
      {
        feature: "Home",
        why: "why",
        paths: ["home/**"],
        counterpart: "-",
        decision: "keep ours",
        date: "2024-02-29",
        upstreamCommit: "-",
      },
    ] satisfies Array<RegisterRow>);
  });

  it("returns no rows for a header with no rows under it", () => {
    expect(parseRegister(registerText())).toEqual([]);
  });

  const good = (cell: Partial<Record<"paths" | "decision" | "date" | "commit", string>>) =>
    `| F | w | ${cell.paths ?? "`a/**`"} | c | ${cell.decision ?? "keep ours"} | ${cell.date ?? "2026-11-28"} | ${cell.commit ?? "-"} |`;

  it.each([
    [
      "unknown decision",
      good({ decision: "keep theirs" }),
      /line 6: unknown decision "keep theirs"/,
    ],
    ["a path cell with no backticks", good({ paths: "apps/web/**" }), /line 6: .*at least one/],
    ["an empty path cell", good({ paths: "" }), /line 6: .*at least one/],
    ["a month of 13", good({ date: "2026-13-01" }), /line 6: date must be YYYY-MM-DD/],
    ["a 30th of February", good({ date: "2026-02-30" }), /line 6: date must be YYYY-MM-DD/],
    ["a non-leap 29th of February", good({ date: "2026-02-29" }), /line 6: date must be/],
    ["a date without zero padding", good({ date: "2026-2-3" }), /line 6: date must be/],
    ["a 6-character sha", good({ commit: "abcdef" }), /line 6: upstream commit must be/],
    ["a 41-character sha", good({ commit: "a".repeat(41) }), /line 6: upstream commit must be/],
    ["a non-hex sha", good({ commit: "abcdefg" }), /line 6: upstream commit must be/],
    ["an empty sha", good({ commit: "" }), /line 6: upstream commit must be/],
    [
      "six cells",
      "| F | w | `a/**` | c | keep ours | 2026-11-28 |",
      /line 6: expected 7 cells, found 6/,
    ],
  ])("rejects %s, naming its line", (_name, badRow, message) => {
    const error = parseError(registerText(good({}), badRow));
    expect(error).toBeInstanceOf(RegisterInputError);
    expect(error.message).toMatch(message);
  });

  it.each([
    ["7-character sha", "abcdef0"],
    ["40-character sha", "a".repeat(40)],
    ["dash", "-"],
  ])("accepts a %s", (_name, commit) => {
    const [parsed] = parseRegister(registerText(good({ commit })));
    expect(parsed?.upstreamCommit).toBe(commit);
  });

  it("rejects text with no header row", () => {
    const error = parseError(`# Features\n\n| Feature | Paths |\n| --- | --- |\n${WEB}\n`);
    expect(error).toBeInstanceOf(RegisterInputError);
    expect(error.message).toMatch(/no header row/);
  });

  it("rejects a header row that appears twice", () => {
    const error = parseError(`${registerText(WEB)}\n${HEADER}\n${DIVIDER}\n${SERVER}\n`);
    expect(error.message).toMatch(/line 7: the header row appears twice/);
  });
});

describe("register.ts check", () => {
  it("prints every unregistered path then the count, and exits 3", () => {
    using fixture = createFixture();
    const register = withRegister(fixture, registerText(WEB, SERVER));
    const result = cli(fixture, ["check", "--upstream", "upstream", "--register", register]);
    expect(result.status).toBe(3);
    expect(outputLines(result.stdout)).toEqual([
      "apps/mobile/new.ts",
      "blob/bytes.bin",
      "legacy/rename-extra.md",
      "misc/shared.txt",
      "4 of 8 fork-changed path(s) match no register row",
    ]);
  });

  it("reports a single unregistered path as one", () => {
    using fixture = createFixture();
    const register = withRegister(fixture, registerText(WEB, SERVER, MOBILE, REST));
    const result = cli(fixture, ["check", "--upstream", "upstream", "--register", register]);
    expect(result.status).toBe(3);
    expect(outputLines(result.stdout)).toEqual([
      "misc/shared.txt",
      "1 of 8 fork-changed path(s) match no register row",
    ]);
  });

  it("exits 0 and prints the covered count when every path has a row", () => {
    using fixture = createFixture();
    const register = withRegister(fixture, registerText(WEB, SERVER, MOBILE, REST, MISC));
    const result = cli(fixture, ["check", "--upstream", "upstream", "--register", register]);
    expect(result.status).toBe(0);
    expect(outputLines(result.stdout)).toEqual([
      "8 fork-changed path(s), all covered by a register row",
    ]);
  });

  it.each([
    [
      "a keep ours row wins over an adopt theirs row",
      [row("Toolbar", ["web/toolbar.txt"], "adopt theirs")],
      0,
    ],
    [
      "a keep ours row wins over an adopt theirs, rebuild ours row",
      [row("Toolbar", ["web/toolbar.txt"], "adopt theirs, rebuild ours")],
      0,
    ],
    ["two rows with the same decision agree", [row("Toolbar", ["web/toolbar.txt"])], 0],
  ])("exits 0 when %s", (_name, extra, status) => {
    using fixture = createFixture();
    const register = withRegister(fixture, registerText(WEB, SERVER, MOBILE, REST, MISC, ...extra));
    const result = cli(fixture, ["check", "--upstream", "upstream", "--register", register]);
    expect(result.status).toBe(status);
    expect(outputLines(result.stdout)).toEqual([
      "8 fork-changed path(s), all covered by a register row",
    ]);
  });

  it.each([
    ["adopt theirs", "adopt theirs, rebuild ours"],
    ["adopt theirs, rebuild ours", "adopt theirs"],
  ])("exits 3 naming the path and both rows when %s meets %s and no row keeps ours", (a, b) => {
    using fixture = createFixture();
    const register = withRegister(
      fixture,
      registerText(
        row("Web", ["web/**", "apps/web/**"], a),
        row("Toolbar", ["web/toolbar.txt"], b),
        SERVER,
        MOBILE,
        REST,
        MISC,
      ),
    );
    const result = cli(fixture, ["check", "--upstream", "upstream", "--register", register]);
    expect(result.status).toBe(3);
    const named = outputLines(result.stdout).filter((line) => line.includes("web/toolbar.txt"));
    expect(named).toHaveLength(1);
    expect(named[0]).toContain(`Web (${a})`);
    expect(named[0]).toContain(`Toolbar (${b})`);
    expect(result.stdout).not.toContain("apps/web/src/feature/deep/a.ts");
  });

  it("exits 3 and lists a path whose only change is the executable bit", () => {
    using repo = createRepo();
    repo.commit("chore: initial import", { "scripts/run.sh": "#!/bin/sh\n", "other/a.txt": "a\n" });
    repo.git("branch", "fork");
    repo.git("switch", "fork");
    NodeFS.chmodSync(NodePath.join(repo.dir, "scripts/run.sh"), 0o755);
    repo.git("add", "-A");
    repo.git("commit", "-m", "chore: make the script executable");
    const register = NodePath.join(repo.dir, "register.md");
    NodeFS.writeFileSync(register, registerText(row("Other", ["other/**"])));
    const result = NodeChildProcess.spawnSync(
      "node",
      [SCRIPT, "check", "--upstream", "upstream", "--register", register],
      { cwd: repo.dir, encoding: "utf8", env: GIT_ENV },
    );
    expect(result.status).toBe(3);
    expect(outputLines(result.stdout)).toEqual([
      "scripts/run.sh",
      "1 of 1 fork-changed path(s) match no register row",
    ]);
  });

  it("finds the default register under the repository top from a subdirectory", () => {
    using fixture = createFixture();
    withRegister(fixture, registerText(WEB, SERVER, MOBILE, REST, MISC));
    const result = cli(
      fixture,
      ["check", "--upstream", "upstream"],
      NodePath.join(fixture.dir, "apps/web/src"),
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("8 fork-changed path(s)");
  });

  it.each([
    [
      "an unknown decision",
      registerText(row("Web", ["web/**"], "keep theirs")),
      /line 5.*unknown decision/,
    ],
    ["no header row", "# Features\n", /no header row/],
    [
      "a row whose Paths cell is empty",
      registerText(WEB, "| Web | a reason |  | an upstream feature | keep ours | 2026-11-28 | - |"),
      /line 6:.*at least one backticked path/,
    ],
  ])("exits 2 for a register with %s", (_name, text, message) => {
    using fixture = createFixture();
    const register = withRegister(fixture, text);
    const result = cli(fixture, ["check", "--upstream", "upstream", "--register", register]);
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(message);
    expect(result.stdout).toBe("");
  });

  it("exits 2 for a missing register file and a missing --upstream", () => {
    using fixture = createFixture();
    const missing = cli(fixture, [
      "check",
      "--upstream",
      "upstream",
      "--register",
      NodePath.join(fixture.dir, "nope.md"),
    ]);
    expect(missing.status).toBe(2);
    expect(missing.stderr).toMatch(/cannot read register/);
    expect(cli(fixture, ["check"]).status).toBe(2);
    expect(cli(fixture, ["frobnicate"]).status).toBe(2);
  });

  it("exits 1 when upstream does not resolve", () => {
    using fixture = createFixture();
    const register = withRegister(fixture, registerText(WEB));
    const result = cli(fixture, ["check", "--upstream", "no-such-ref", "--register", register]);
    expect(result.status).toBe(1);
  });

  it("prints usage for --help", () => {
    using fixture = createFixture();
    const result = cli(fixture, ["--help"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("check  --upstream <ref>");
  });
});

describe("register.ts triage", () => {
  const TOOLBAR_ROW = row("Toolbar", ["web/toolbar.txt"], "adopt theirs");
  it.each([
    ["after", [WEB, SERVER, MOBILE, TOOLBAR_ROW]],
    ["before", [TOOLBAR_ROW, WEB, SERVER, MOBILE]],
    [
      "around, with a second adopt theirs row",
      [TOOLBAR_ROW, WEB, SERVER, MOBILE, row("Also toolbar", ["web/*.txt"], "adopt theirs")],
    ],
  ])(
    "groups conflicts by row, an adopt theirs row listed %s the keep ours row that owns the path loses it, then lists rename-only and unregistered ones",
    (_name, rows) => {
      using fixture = createFixture();
      const register = withRegister(fixture, registerText(...rows));
      const result = cli(fixture, ["triage", "--upstream", "upstream", "--register", register]);
      expect(result.status).toBe(0);
      const [headline] = outputLines(result.stdout);
      expect(headline).toMatch(/: 5 conflicted path\(s\)$/);

      expect(sectionOf(result.stdout, "Web (keep ours)")).toEqual([
        "fork-changed paths covered: 2",
        "upstream commits touching them: 2",
        "conflicts:",
        "  web/toolbar.txt",
      ]);
      const server = sectionOf(result.stdout, "Server (keep ours)");
      expect(server.slice(0, 3)).toEqual([
        "fork-changed paths covered: 2",
        "upstream commits touching them: 1",
        "conflicts:",
      ]);
      expect(server.slice(3).toSorted()).toEqual(["  server/gone.ts", "  server/stray.txt"]);
      expect(sectionOf(result.stdout, "Mobile (keep ours)")).toEqual([
        "fork-changed paths covered: 1",
        "upstream commits touching them: 0",
        "conflicts: none",
      ]);
      expect(sectionOf(result.stdout, "Toolbar (adopt theirs)")).toEqual([
        "fork-changed paths covered: 0",
        "upstream commits touching them: 0",
        "conflicts: none",
      ]);
      expect(sectionOf(result.stdout, "Rename-only conflicts")).toEqual([
        "  legacy/rename-conflict.md",
      ]);
      expect(sectionOf(result.stdout, "Conflicts in no register row")).toEqual([
        "  misc/shared.txt",
      ]);
    },
  );

  it("prints rows in register order and reports none when nothing conflicts", () => {
    using fixture = createFixture();
    fixture.git("switch", "-c", "clean", "upstream");
    fixture.commit("feat: clean fork work", { "apps/mobile/new.ts": "export const mobile = 1;\n" });
    const register = withRegister(fixture, registerText(MOBILE, WEB));
    const result = cli(fixture, ["triage", "--upstream", "upstream", "--register", register]);
    expect(result.status).toBe(0);
    expect(outputLines(result.stdout)[0]).toMatch(/: 0 conflicted path\(s\)$/);
    const headings = result.stdout.split("\n").filter((line) => line.startsWith("## "));
    expect(headings).toEqual([
      "## Mobile (keep ours)",
      "## Web (keep ours)",
      "## Rename-only conflicts (take upstream's side; the rebrand re-applies)",
      "## Conflicts in no register row",
    ]);
    expect(sectionOf(result.stdout, "Rename-only conflicts")).toEqual(["none"]);
    expect(sectionOf(result.stdout, "Conflicts in no register row")).toEqual(["none"]);
  });

  it("exits 2 for a malformed register", () => {
    using fixture = createFixture();
    const register = withRegister(fixture, registerText(row("Web", ["web/**"], "maybe")));
    const result = cli(fixture, ["triage", "--upstream", "upstream", "--register", register]);
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/line 5.*unknown decision/);
  });
});
