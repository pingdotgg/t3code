// oxlint-disable effecttsgo/node-builtin-import -- test fixtures use the Node temp filesystem.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { parseFactoryConfig } from "./factory-status.ts";
import {
  countKnownFindingsForTest,
  readKnownFindingsCount,
  readProjectHealth,
} from "./project-health.ts";

const temporary: Array<string> = [];
afterEach(() => {
  for (const home of temporary.splice(0)) {
    NodeFS.rmSync(home, { recursive: true, force: true });
  }
});

const testHome = () => {
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "project-health-"));
  temporary.push(home);
  return home;
};

describe("project health", () => {
  it("checklist 35: counts only hyphen and numbered finding lines", () => {
    expect(
      countKnownFindingsForTest("- first\nordinary\nN. numbered\n1. numbered\n- second\n"),
    ).toBe(3);
  });

  it("checklist 35: reads at most one capped known-findings file", async () => {
    const home = testHome();
    const root = NodePath.join(home, "Code", "almanac");
    NodeFS.mkdirSync(NodePath.join(root, "factory"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(root, "factory", "KNOWN-FINDINGS.md"),
      "- first\n1. second\nignored",
    );

    await expect(
      readKnownFindingsCount(home, {
        key: "almanac",
        name: "Almanac",
        repo: "example-org/almanac",
        root: "almanac",
      }),
    ).resolves.toBe(2);
  });

  it("checklist 36: stores only fixed file names and existence", async () => {
    const home = testHome();
    const root = NodePath.join(home, "Code", "almanac");
    NodeFS.mkdirSync(root, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(root, "CLAUDE.md"), "guide");
    NodeFS.writeFileSync(NodePath.join(root, "BOARD.md"), "board");

    const health = await readProjectHealth(home, {
      key: "almanac",
      name: "Almanac",
      repo: "example-org/almanac",
      root: "almanac",
    });
    expect(health.files.guide).toEqual({ name: "CLAUDE.md", exists: true });
    expect(health.files.board).toEqual({ name: "BOARD.md", exists: true });
    expect(health.files.spec).toEqual({ name: "SPEC.md", exists: false });
  });

  it("checklist 35: refuses a symlinked factory folder", async () => {
    const home = testHome();
    const root = NodePath.join(home, "Code", "almanac");
    const elsewhere = NodePath.join(home, "elsewhere");
    NodeFS.mkdirSync(root, { recursive: true });
    NodeFS.mkdirSync(elsewhere);
    NodeFS.writeFileSync(NodePath.join(elsewhere, "KNOWN-FINDINGS.md"), "- outside\n");
    NodeFS.symlinkSync(elsewhere, NodePath.join(root, "factory"), "dir");

    await expect(
      readKnownFindingsCount(home, {
        key: "almanac",
        name: "Almanac",
        repo: "example-org/almanac",
        root: "almanac",
      }),
    ).resolves.toBeUndefined();
  });

  it("checklist 35: refuses a findings FIFO without reading it", async () => {
    const home = testHome();
    const root = NodePath.join(home, "Code", "almanac");
    NodeFS.mkdirSync(NodePath.join(root, "factory"), { recursive: true });
    NodeChildProcess.execFileSync("mkfifo", [NodePath.join(root, "factory", "KNOWN-FINDINGS.md")]);

    await expect(
      readKnownFindingsCount(home, {
        key: "almanac",
        name: "Almanac",
        repo: "example-org/almanac",
        root: "almanac",
      }),
    ).resolves.toBeUndefined();
  });

  it.each(["../elsewhere", "bad root", "/absolute", 42, null])(
    "checklist 35: refuses an invalid configured root %j",
    (root) => {
      expect(
        parseFactoryConfig(
          JSON.stringify({
            mac: "Synthetic Mac",
            projects: [
              {
                key: "synthetic-almanac",
                name: "Synthetic Almanac",
                repo: "example-org/almanac",
                root,
              },
            ],
          }),
        ),
      ).toEqual({ ok: false, errorCategory: "bad-config" });
    },
  );
});
