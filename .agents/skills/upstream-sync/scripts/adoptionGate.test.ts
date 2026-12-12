// @effect-diagnostics nodeBuiltinImport:off - drives real git in throwaway repositories.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import { EXCEPTIONS_HEADER, parseExceptions, type GateReport } from "./adoptionGate.ts";
import { RegisterInputError } from "./register.ts";

const SCRIPT = NodePath.join(import.meta.dirname, "adoptionGate.ts");
const REGISTER = "docs/operations/rucode-features.md";
const MAIN_HEADER =
  "| Feature | Why | Paths | Upstream counterpart | Decision | Date | Upstream commit |";
const EXCEPTION_HEADER = "| Row | Paths | Behavior check | Reason | Date |";
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const ADOPTION = [
  "Adopted",
  "Reason",
  "`adopted/**`",
  "Upstream",
  "adopt theirs",
  "2026-11-28",
  "-",
];
const KEEP =
  "| Ours | Reason | `ours/**`<br>`docs/**`<br>`checks/**` | - | keep ours | 2026-11-28 | - |";
const CHECK = "checks/a.behavior.test.ts";
const MISSING = "checks/missing.test.ts";
const WELCOME = "Welcome to T3 Code\n";
const EDIT = "Changed behavior\n";

function tableRow(cells: readonly string[]): string {
  return `| ${cells.join(" | ")} |`;
}

function exceptionRow(overrides: { row?: string; paths?: string; checks?: string } = {}): string {
  return tableRow([
    overrides.row ?? "Adopted",
    overrides.paths ?? "`adopted/a.txt`",
    overrides.checks ?? `\`${CHECK}\``,
    "Reviewed behavior",
    "2026-12-10",
  ]);
}

function registerText(
  options: { adoption?: readonly string[]; extra?: string; exceptions?: string[] } = {},
) {
  return [
    "# Features",
    "",
    MAIN_HEADER,
    "| --- | --- | --- | --- | --- | --- | --- |",
    tableRow(options.adoption ?? ADOPTION),
    KEEP,
    options.extra ?? "",
    "",
    "## Adoption exceptions",
    "",
    "<!-- prettier-ignore -->",
    EXCEPTION_HEADER,
    "| --- | --- | --- | --- | --- |",
    ...(options.exceptions ?? []),
    "",
  ].join("\n");
}

function createRepo() {
  const dir = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "adoption-gate-")),
  );
  const git = (...args: string[]) => {
    const result = NodeChildProcess.spawnSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      env: GIT_ENV,
    });
    if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
    return result.stdout.trim();
  };
  const write = (path: string, content: string) => {
    const absolute = NodePath.join(dir, path);
    NodeFS.mkdirSync(NodePath.dirname(absolute), { recursive: true });
    NodeFS.writeFileSync(absolute, content);
  };
  const commit = (files: Record<string, string>) => {
    for (const [path, content] of Object.entries(files)) write(path, content);
    git("add", "-A");
    git("commit", "-m", "Fixture change");
    return git("rev-parse", "HEAD");
  };
  const remove = () => NodeFS.rmSync(dir, { recursive: true, force: true });
  try {
    git("init", "-b", "upstream", "--object-format=sha1");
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

function createFixture(baseRegister = registerText()) {
  const repo = createRepo();
  try {
    const upstreamPin = repo.commit({
      "adopted/a.txt": WELCOME,
      "adopted/z.txt": "Later\n",
      "ours/b.txt": "Ours\n",
    });
    repo.git("branch", "fork");
    repo.commit({ "upstream-only.txt": "Upstream tip\n" });
    repo.git("switch", "fork");
    const base = repo.commit({ [REGISTER]: baseRegister, [CHECK]: "export {};\n" });
    return { ...repo, upstreamPin, base };
  } catch (error) {
    repo[Symbol.dispose]();
    throw error;
  }
}

type Fixture = ReturnType<typeof createFixture>;

function cli(fixture: Fixture, args: readonly string[], cwd = fixture.dir) {
  return NodeChildProcess.spawnSync("node", [SCRIPT, ...args], {
    cwd,
    encoding: "utf8",
    env: GIT_ENV,
  });
}

function report(
  fixture: Fixture,
  exit: 0 | 3,
  {
    base = fixture.base,
    cwd = fixture.dir,
    args = [],
  }: {
    base?: string;
    cwd?: string;
    args?: readonly string[];
  } = {},
): GateReport {
  const result = cli(fixture, ["--upstream", "upstream", "--base", base, "--json", ...args], cwd);
  expect(result.stderr).toBe("");
  expect(result.status).toBe(exit);
  return JSON.parse(result.stdout) as GateReport;
}

function adoption(
  path: string,
  status: "pass" | "fail" | "exception",
  via: "row-updated" | "identity-only" | "exception" | "none",
  row = "Adopted",
) {
  return { id: `adoption:${path}`, row, status, via, detail: expect.stringMatching(/^[^\r\n]+$/) };
}

const STALE_DETAIL =
  'adoption row "Adopted" was not updated and no exception names a behavior check';

describe("adoptionGate adoption items", () => {
  it.each([
    ["modified", "adopted/a.txt", { "adopted/a.txt": EDIT }],
    ["added", "adopted/new.txt", { "adopted/new.txt": EDIT }],
    ["deleted", "adopted/z.txt", {}],
    [
      "renamed with an additional edit",
      "adopted/a.txt",
      { "adopted/a.txt": "Welcome to RuCode\nExtra\n" },
    ],
  ] as const)(
    "fails a %s path with an unchanged adoption row and no exception",
    (change, path, files) => {
      using fixture = createFixture();
      if (change === "deleted") fixture.git("rm", path);
      fixture.commit(files);
      expect(report(fixture, 3)).toMatchObject({
        status: "fail",
        items: [
          { id: "coverage", status: "pass" },
          { id: "row-agreement", status: "pass" },
          { ...adoption(path, "fail", "none"), detail: STALE_DETAIL },
        ],
      });
    },
  );

  it("requires an update for an unchanged rebuild-ours adoption row too", () => {
    using fixture = createFixture(
      registerText({ adoption: ADOPTION.with(4, "adopt theirs, rebuild ours") }),
    );
    fixture.commit({ "adopted/a.txt": EDIT });
    expect(report(fixture, 3).items.slice(2)).toEqual([adoption("adopted/a.txt", "fail", "none")]);
  });

  it.each([
    ["feature", 0, "New owner"],
    ["reason", 1, "New reason"],
    ["paths", 2, "`adopted/**`<br>`more/**`"],
    ["counterpart", 3, "New counterpart"],
    ["decision", 4, "adopt theirs, rebuild ours"],
    ["date", 5, "2026-12-10"],
    ["upstream commit", 6, "163c174803"],
  ] as const)("passes via row-updated when only the row's %s changes", (_field, index, value) => {
    using fixture = createFixture();
    fixture.commit({
      "adopted/a.txt": EDIT,
      [REGISTER]: registerText({ adoption: ADOPTION.with(index, value) }),
    });
    expect(report(fixture, 0).items.slice(2)).toEqual([
      adoption("adopted/a.txt", "pass", "row-updated", index === 0 ? value : "Adopted"),
    ]);
  });

  it("does not excuse an adoption edit when another row changes", () => {
    using fixture = createFixture();
    fixture.commit({
      "adopted/a.txt": EDIT,
      [REGISTER]: registerText().replace(KEEP, KEEP.replace("2026-11-28", "2026-12-10")),
    });
    expect(report(fixture, 3).items.slice(2)).toEqual([adoption("adopted/a.txt", "fail", "none")]);
  });

  it("requires an update to the existing row that takes over an edited path", () => {
    const fallback = tableRow(ADOPTION.with(0, "Fallback").with(2, "`adopted/a.txt`"));
    using fixture = createFixture(registerText({ extra: fallback }));
    fixture.commit({ "adopted/a.txt": EDIT });
    expect(report(fixture, 3).items.slice(2)).toEqual([
      { ...adoption("adopted/a.txt", "fail", "none"), detail: STALE_DETAIL },
    ]);

    fixture.commit({
      [REGISTER]: registerText({ adoption: ADOPTION.with(2, "`adopted/z.txt`"), extra: fallback }),
    });

    expect(report(fixture, 3).items.slice(2)).toEqual([
      {
        id: "adoption:adopted/a.txt",
        row: "Fallback",
        status: "fail",
        via: "none",
        detail: 'adoption row "Fallback" was not updated and no exception names a behavior check',
      },
    ]);
  });

  it("requires an update when an unchanged adoption row takes over from keep ours", () => {
    const override = "| Override | Reason | `adopted/a.txt` | - | keep ours | 2026-11-28 | - |";
    using fixture = createFixture(registerText({ extra: override }));
    const beforeTransfer = fixture.commit({ "adopted/a.txt": EDIT });
    fixture.commit({ [REGISTER]: registerText() });

    expect(report(fixture, 3)).toMatchObject({
      status: "fail",
      items: [
        { id: "coverage", status: "pass" },
        { id: "row-agreement", status: "pass" },
        { ...adoption("adopted/a.txt", "fail", "none"), detail: STALE_DETAIL },
      ],
    });
    expect(report(fixture, 0, { base: beforeTransfer }).items.map(({ id }) => id)).toEqual([
      "coverage",
      "row-agreement",
    ]);
  });

  it("reports a matching reviewed exception when every check is tracked at HEAD", () => {
    using fixture = createFixture();
    fixture.commit({
      "adopted/a.txt": EDIT,
      "checks/second.ts": "export {};\n",
      [REGISTER]: registerText({
        exceptions: [
          exceptionRow({
            paths: "`elsewhere/**`<br>`adopted/*.txt`",
            checks: `\`${CHECK}\`<br>\`./checks/second.ts\``,
          }),
        ],
      }),
    });
    NodeFS.unlinkSync(NodePath.join(fixture.dir, CHECK));
    const result = report(fixture, 0, { cwd: NodePath.join(fixture.dir, "adopted") });
    expect(result.status).toBe("pass");
    expect(result.items.slice(2)).toEqual([adoption("adopted/a.txt", "exception", "exception")]);
  });

  it.each([
    ["another row", { row: "adopted" }],
    ["another path", { paths: "`adopted/z.txt`" }],
  ] as const)("fails when an exception names %s", (_name, overrides) => {
    using fixture = createFixture();
    fixture.commit({
      "adopted/a.txt": EDIT,
      [REGISTER]: registerText({ exceptions: [exceptionRow(overrides)] }),
    });
    expect(report(fixture, 3).items.slice(2)).toEqual([adoption("adopted/a.txt", "fail", "none")]);
  });

  it("fails when a glob does not explicitly match a hidden path", () => {
    const base = registerText({ adoption: ADOPTION.with(2, "`adopted/**`<br>`adopted/.*`") });
    using fixture = createFixture(base);
    fixture.commit({
      "adopted/.hidden": EDIT,
      [REGISTER]: `${base}${exceptionRow({ paths: "`adopted/**`" })}\n`,
    });
    expect(report(fixture, 3).items.slice(2)).toEqual([
      adoption("adopted/.hidden", "fail", "none"),
    ]);
  });

  it.each([
    ["absent", MISSING],
    ["untracked", MISSING],
    ["deleted at HEAD", CHECK],
    ["a directory at HEAD", "checks/nested"],
  ])("fails and names a behavior check that is %s", (kind, missing) => {
    using fixture = createFixture();
    if (kind === "deleted at HEAD") fixture.git("rm", CHECK);
    fixture.commit({
      "adopted/a.txt": EDIT,
      "checks/nested/second.ts": "export {};\n",
      [REGISTER]: registerText({
        exceptions: [exceptionRow({ checks: `\`${missing}\`<br>\`checks/nested/second.ts\`` })],
      }),
    });
    if (kind === "untracked") fixture.write(missing, "export {};\n");
    const items = report(fixture, 3).items.slice(2);
    expect(items).toEqual([adoption("adopted/a.txt", "fail", "none")]);
    expect(items[0]?.detail).toContain(missing);
  });

  it("fails when the last of several behavior checks is missing", () => {
    using fixture = createFixture();
    fixture.commit({
      "adopted/a.txt": EDIT,
      [REGISTER]: registerText({
        exceptions: [exceptionRow({ checks: `\`${CHECK}\`<br>\`${MISSING}\`` })],
      }),
    });
    const items = report(fixture, 3).items.slice(2);
    expect(items).toEqual([adoption("adopted/a.txt", "fail", "none")]);
    expect(items[0]?.detail).toContain(MISSING);
  });

  it("accepts a valid exception after a matching exception with a missing check", () => {
    using fixture = createFixture(
      registerText({ exceptions: [exceptionRow({ checks: `\`${MISSING}\`` }), exceptionRow()] }),
    );
    fixture.commit({ "adopted/a.txt": EDIT });
    expect(report(fixture, 0).items.slice(2)).toEqual([
      adoption("adopted/a.txt", "exception", "exception"),
    ]);
  });

  it.each([CHECK, MISSING])(
    "reports a rename-only change before considering the exception for %s",
    (check) => {
      using fixture = createFixture();
      fixture.commit({
        "adopted/a.txt": "Welcome to RuCode\n",
        [REGISTER]: registerText({ exceptions: [exceptionRow({ checks: `\`${check}\`` })] }),
      });
      expect(report(fixture, 0).items.slice(2)).toEqual([
        adoption("adopted/a.txt", "exception", "identity-only"),
      ]);
    },
  );

  it("prefers a row update to both identity-only and a valid reviewed exception", () => {
    using fixture = createFixture();
    fixture.commit({
      "adopted/a.txt": "Welcome to RuCode\n",
      [REGISTER]: registerText({
        adoption: ADOPTION.with(5, "2026-12-10"),
        exceptions: [exceptionRow()],
      }),
    });
    expect(report(fixture, 0).items.slice(2)).toEqual([
      adoption("adopted/a.txt", "pass", "row-updated"),
    ]);
  });

  it("emits no adoption items for ordinary and overlapping keep-ours paths or earlier adoption edits", () => {
    using fixture = createFixture(
      registerText({ adoption: ADOPTION.with(2, "`adopted/**`<br>`ours/overlap.txt`") }),
    );
    const base = fixture.commit({ "adopted/a.txt": EDIT });
    fixture.commit({ "ours/b.txt": EDIT, "ours/overlap.txt": EDIT });
    expect(report(fixture, 0, { base }).items.map(({ id }) => id)).toEqual([
      "coverage",
      "row-agreement",
    ]);
  });
});

describe("adoptionGate checklist and CLI", () => {
  it("prints only JSON with resolved commits and all items in order", () => {
    using fixture = createFixture();
    const head = fixture.commit({
      "adopted/z.txt": EDIT,
      "adopted/a.txt": "Welcome to RuCode\n",
      "uncovered.txt": EDIT,
    });
    const result = report(fixture, 3);
    expect(result).toEqual({
      head,
      base: fixture.base,
      upstreamPin: fixture.upstreamPin,
      status: "fail",
      items: [
        { id: "coverage", status: "fail", detail: expect.stringMatching(/\b1\b.*uncovered\.txt/) },
        { id: "row-agreement", status: "pass", detail: expect.stringMatching(/^[^\r\n]+$/) },
        adoption("adopted/a.txt", "exception", "identity-only"),
        adoption("adopted/z.txt", "fail", "none"),
      ],
    });
    for (const sha of [result.head, result.base, result.upstreamPin])
      expect(sha).toMatch(/^[0-9a-f]{40}$/);
  });

  it("reports a later passing adoption item after earlier failures", () => {
    const firstRow = ADOPTION.with(2, "`adopted/a.txt`");
    const laterRow = ADOPTION.with(0, "Later").with(2, "`adopted/z.txt`");
    using fixture = createFixture(registerText({ adoption: firstRow, extra: tableRow(laterRow) }));
    fixture.commit({
      "uncovered.txt": EDIT,
      "adopted/a.txt": EDIT,
      "adopted/z.txt": EDIT,
      [REGISTER]: registerText({
        adoption: firstRow,
        extra: tableRow(laterRow.with(5, "2026-12-10")),
      }),
    });

    expect(report(fixture, 3)).toMatchObject({
      status: "fail",
      items: [
        { id: "coverage", status: "fail", detail: expect.stringContaining("uncovered.txt") },
        { id: "row-agreement", status: "pass" },
        { ...adoption("adopted/a.txt", "fail", "none"), detail: STALE_DETAIL },
        adoption("adopted/z.txt", "pass", "row-updated", "Later"),
      ],
    });
  });

  it("reports both adoption failures when the register checks pass", () => {
    using fixture = createFixture();
    fixture.commit({ "adopted/z.txt": EDIT, "adopted/a.txt": EDIT });

    expect(report(fixture, 3)).toMatchObject({
      status: "fail",
      items: [
        { id: "coverage", status: "pass" },
        { id: "row-agreement", status: "pass" },
        { ...adoption("adopted/a.txt", "fail", "none"), detail: STALE_DETAIL },
        { ...adoption("adopted/z.txt", "fail", "none"), detail: STALE_DETAIL },
      ],
    });
  });

  it.each([20, 21])(
    "reports the full count and at most 20 paths in both checks with %i failures",
    (count) => {
      using fixture = createFixture(
        registerText({
          extra:
            "| Second | Reason | `adopted/**` | - | adopt theirs, rebuild ours | 2026-11-28 | - |",
        }),
      );
      const names = Array.from({ length: count }, (_, index) => String(index).padStart(2, "0"));
      fixture.commit(
        Object.fromEntries(
          names.flatMap((name) => [
            [`uncovered/${name}.txt`, EDIT],
            [`adopted/${name}.txt`, EDIT],
          ]),
        ),
      );
      const [coverage, agreement] = report(fixture, 3).items;
      expect(coverage).toMatchObject({
        id: "coverage",
        status: "fail",
        detail: expect.stringMatching(new RegExp(`^${count}\\b`)),
      });
      expect(agreement).toMatchObject({
        id: "row-agreement",
        status: "fail",
        detail: expect.stringMatching(new RegExp(`^${count}\\b`)),
      });
      expect(coverage?.detail.match(/uncovered\/\d{2}\.txt/g)).toEqual(
        names.slice(0, 20).map((name) => `uncovered/${name}.txt`),
      );
      expect(agreement?.detail.match(/adopted\/\d{2}\.txt/g)).toEqual(
        names.slice(0, 20).map((name) => `adopted/${name}.txt`),
      );
    },
  );

  it("reports no adoption items for identical base and head and finds the default register from a subdirectory", () => {
    using fixture = createFixture();
    const result = report(fixture, 0, { base: "HEAD", cwd: NodePath.join(fixture.dir, "adopted") });
    expect(result).toMatchObject({ status: "pass", head: fixture.base, base: fixture.base });
    expect(result.items.map(({ id, status }) => [id, status])).toEqual([
      ["coverage", "pass"],
      ["row-agreement", "pass"],
    ]);
  });

  it("reads a custom register at the same repository-relative path at base", () => {
    using fixture = createFixture();
    const alternate = "docs/alternate.md";
    const base = fixture.commit({ [alternate]: registerText() });
    fixture.commit({
      "adopted/a.txt": EDIT,
      [alternate]: registerText({ adoption: ADOPTION.with(5, "2026-12-10") }),
    });
    expect(
      report(fixture, 0, {
        base,
        args: ["--register", "alternate.md"],
        cwd: NodePath.join(fixture.dir, "docs"),
      }).items.slice(2),
    ).toEqual([adoption("adopted/a.txt", "pass", "row-updated")]);
  });

  it("lists all and only non-pass items, followed by a human summary", () => {
    using fixture = createFixture();
    fixture.commit({ "adopted/a.txt": "Welcome to RuCode\n", "adopted/z.txt": EDIT });
    const result = cli(fixture, ["--upstream", "upstream", "--base", fixture.base]);
    expect(result.status).toBe(3);
    expect(result.stderr).toBe("");
    expect(result.stdout.trimEnd().split("\n")).toEqual([
      expect.stringMatching(/adoption:adopted\/a\.txt.*identity-only/),
      expect.stringMatching(/adoption:adopted\/z\.txt.*not updated/),
      expect.stringMatching(/\bfail\b.*\b4\b/),
    ]);
  });

  it.each([
    ["missing upstream", ["--base", "HEAD"], /needs --upstream/],
    ["missing base", ["--upstream", "upstream"], /needs --base/],
    [
      "empty register argument",
      ["--upstream", "upstream", "--base", "HEAD", "--register="],
      /--register/,
    ],
    ["unknown flag", ["--unknown"], /Unknown option/],
  ] as const)("exits 2 with usage for %s", (_name, args, message) => {
    using fixture = createFixture();
    const result = cli(fixture, [...args, "--json"]);
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(message);
    expect(result.stderr).toContain("Usage:");
  });

  it.each([
    [
      "missing at base",
      (fixture: Fixture) => fixture.upstreamPin,
      registerText(),
      /register is missing at base/,
    ],
    [
      "malformed at HEAD",
      (fixture: Fixture) => fixture.base,
      "# No table\n",
      /register has no header row/,
    ],
    [
      "malformed exceptions",
      (fixture: Fixture) => fixture.base,
      registerText({ exceptions: [exceptionRow({ checks: CHECK })] }),
      /line .*backticked/,
    ],
  ] as const)("exits 2 with usage for a register %s", (_name, base, content, message) => {
    using fixture = createFixture();
    fixture.write(REGISTER, content);
    const result = cli(fixture, ["--upstream", "upstream", "--base", base(fixture), "--json"]);
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(message);
    expect(result.stderr).toContain("Usage:");
  });

  it.each([
    ["missing-ref", "HEAD"],
    ["upstream", "missing-ref"],
  ])("exits 1 for unresolved refs %s and %s", (upstream, base) => {
    using fixture = createFixture();
    const result = cli(fixture, ["--upstream", upstream, "--base", base, "--json"]);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(/git rev-parse.*missing-ref/);
    expect(result.stderr).not.toContain("Usage:");
  });

  it("prints usage for --help without required flags", () => {
    using fixture = createFixture();
    const result = cli(fixture, ["--help"]);
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("--upstream <ref> --base <ref> [--register <path>] [--json]");
  });
});

describe("parseExceptions", () => {
  it.each([
    "",
    registerText().split("## Adoption exceptions")[0] ?? "",
    `${EXCEPTION_HEADER}\n| --- | --- | --- | --- | --- |`,
  ])("returns no exceptions for an absent or empty section", (text) => {
    expect(parseExceptions(text)).toEqual([]);
  });

  it("parses every field, escaped pipes and multiple backticked entries with a divider", () => {
    expect(EXCEPTIONS_HEADER).toBe(EXCEPTION_HEADER);
    expect(
      parseExceptions(
        [
          "## Adoption exceptions",
          `  ${EXCEPTION_HEADER}  `,
          "| :--- | --- | --- | --- | ---: |",
          "| A \\| B | `adopted/**`<br>`some/\\|.txt` | `checks/a.ts`<br>`checks/b.ts` | A \\| B is reviewed | 2024-02-29 |",
        ].join("\r\n"),
      ),
    ).toEqual([
      {
        row: "A | B",
        paths: ["adopted/**", "some/|.txt"],
        behaviorChecks: ["checks/a.ts", "checks/b.ts"],
        reason: "A | B is reviewed",
        date: "2024-02-29",
      },
    ]);
  });

  it("accepts rows without a divider and stops at the next non-table line", () => {
    expect(
      parseExceptions(
        [EXCEPTION_HEADER, exceptionRow(), "Next section", "| malformed |"].join("\n"),
      ),
    ).toEqual([
      {
        row: "Adopted",
        paths: ["adopted/a.txt"],
        behaviorChecks: [CHECK],
        reason: "Reviewed behavior",
        date: "2026-12-10",
      },
    ]);
  });

  it.each([
    "| Adopted | `a` | `b` | Reason |",
    "| Adopted | `a` | `b` | Reason | 2026-12-10 | extra |",
    "| Adopted | `a` | `b` | Reason | 2026-12-10",
    "| Adopted | adopted/** | `b` | Reason | 2026-12-10 |",
    "| Adopted | ` ` | `b` | Reason | 2026-12-10 |",
    "| Adopted | `a` | checks/a.ts | Reason | 2026-12-10 |",
    "| Adopted | `a` | ` ` | Reason | 2026-12-10 |",
    "| Adopted | `a` | `b` |  | 2026-12-10 |",
    "| Adopted | `a` | `b` | Reason |  |",
    "| Adopted | `a` | `b` | Reason | 2026-2-09 |",
    "| Adopted | `a` | `b` | Reason | 2026-02-29 |",
    "| Adopted | `a` | `b` | Reason | 2026-01-00 |",
    "| Adopted | `a` | `b` | Reason | 2026-01-32 |",
    "| Adopted | `a` | `b` | Reason | 2026-13-01 |",
  ])("rejects a malformed row and identifies its line (%s)", (row) => {
    const parse = () =>
      parseExceptions(["Title", EXCEPTION_HEADER, exceptionRow(), row].join("\n"));
    expect(parse).toThrow(RegisterInputError);
    expect(parse).toThrow(/line 4\b/);
  });
});
