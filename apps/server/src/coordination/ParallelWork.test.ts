// @effect-diagnostics nodeBuiltinImport:off -- Synchronous git fixtures, built before each Effect runs.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { compareCheckouts, type GitRunner } from "./ParallelWork.ts";
import { parseZeroContextDiff } from "./parallelWorkAnalysis.ts";

const roots: string[] = [];

const run = (cwd: string, args: ReadonlyArray<string>) =>
  NodeChildProcess.spawnSync("git", ["-c", "core.quotePath=false", ...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
      GIT_CONFIG_NOSYSTEM: "1",
      HOME: cwd,
    },
  });

const git: GitRunner = (_operation, cwd, args) =>
  Effect.sync(() => {
    const result = run(cwd, args);
    return result.status === null ? null : { exitCode: result.status, stdout: result.stdout };
  });

const must = (cwd: string, ...args: string[]) => {
  const result = run(cwd, args);
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
};

const lines = (count: number, label = "line") =>
  Array.from({ length: count }, (_, index) => `${label} ${index + 1}`).join("\n") + "\n";

/** A repository with `files` on main, and a second checkout of it on branch `other`. */
const repository = (files: Record<string, string>) => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "parallel-work-"));
  roots.push(root);
  const main = NodePath.join(root, "main");
  NodeFS.mkdirSync(main);
  must(main, "init", "-q", "-b", "main");
  for (const [path, content] of Object.entries(files)) write(main, path, content);
  must(main, "add", "-A");
  must(main, "commit", "-q", "-m", "base");
  const other = NodePath.join(root, "other");
  must(main, "worktree", "add", "-q", "-b", "other", other);
  return { main, other };
};

const write = (checkout: string, path: string, content: string) => {
  NodeFS.mkdirSync(NodePath.dirname(NodePath.join(checkout, path)), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(checkout, path), content);
};

/** Stands in for a turn's checkpoint: a commit of the working tree under a private ref. */
const snapshot = (checkout: string, name: string) => {
  must(checkout, "add", "-A");
  must(checkout, "commit", "-q", "--allow-empty", "-m", name);
  const ref = `refs/t3/test/${name}`;
  must(checkout, "update-ref", ref, "HEAD");
  return ref;
};

const compare = (
  cwd: string,
  left: { readonly ref: string; readonly authored: ReadonlyArray<string> },
  right: { readonly ref: string; readonly authored: ReadonlyArray<string> },
) =>
  compareCheckouts(git, {
    cwd,
    left: { ref: left.ref, authored: new Set(left.authored) },
    right: { ref: right.ref, authored: new Set(right.authored) },
  });

afterEach(() => {
  for (const root of roots.splice(0)) NodeFS.rmSync(root, { recursive: true, force: true });
});

describe("compareCheckouts", () => {
  it.effect("tells disjoint hunks, overlapping edits and confirmed conflicts apart", () =>
    Effect.gen(function* () {
      const { main, other } = repository({
        "disjoint.ts": lines(40),
        "same.ts": lines(10),
        "conflict.ts": lines(10),
      });
      write(main, "disjoint.ts", lines(40).replace("line 2\n", "left 2\n"));
      write(other, "disjoint.ts", lines(40).replace("line 35\n", "right 35\n"));
      // The same edit on both sides merges cleanly but still touches the same lines.
      write(main, "same.ts", lines(10).replace("line 5\n", "both 5\n"));
      write(other, "same.ts", lines(10).replace("line 5\n", "both 5\n"));
      write(main, "conflict.ts", lines(10).replace("line 5\n", "left 5\n"));
      write(other, "conflict.ts", lines(10).replace("line 5\n", "right 5\n"));
      const authored = ["disjoint.ts", "same.ts", "conflict.ts"];
      const paths = yield* compare(
        main,
        { ref: snapshot(main, "left"), authored },
        { ref: snapshot(other, "right"), authored },
      );
      expect(paths).toEqual([
        { path: "conflict.ts", level: "conflict" },
        { path: "same.ts", level: "overlapping_edits" },
        { path: "disjoint.ts", level: "shared_path" },
      ]);
    }),
  );

  it.effect("ignores files the other checkout's threads did not write", () =>
    Effect.gen(function* () {
      const { main, other } = repository({ "a.ts": lines(10) });
      write(main, "a.ts", lines(10).replace("line 5\n", "left 5\n"));
      // Changed in the other checkout, but by a pull, not by its threads.
      write(other, "a.ts", lines(10).replace("line 5\n", "right 5\n"));
      const paths = yield* compare(
        main,
        { ref: snapshot(main, "left"), authored: ["a.ts"] },
        { ref: snapshot(other, "right"), authored: ["b.ts"] },
      );
      expect(paths).toBeNull();
    }),
  );

  it.effect("confirms a modify/delete conflict and lets a rename merge", () =>
    Effect.gen(function* () {
      const { main, other } = repository({ "gone.ts": lines(10), "moved.ts": lines(30) });
      NodeFS.rmSync(NodePath.join(main, "gone.ts"));
      write(other, "gone.ts", lines(10).replace("line 1\n", "kept 1\n"));
      NodeFS.renameSync(NodePath.join(main, "moved.ts"), NodePath.join(main, "renamed.ts"));
      write(other, "moved.ts", lines(30).replace("line 20\n", "edit 20\n"));
      const paths = yield* compare(
        main,
        { ref: snapshot(main, "left"), authored: ["gone.ts", "renamed.ts"] },
        { ref: snapshot(other, "right"), authored: ["gone.ts", "moved.ts"] },
      );
      expect(paths).toEqual([
        { path: "gone.ts", level: "conflict" },
        { path: "moved.ts", level: "shared_path" },
      ]);
    }),
  );

  it.effect("says nothing for a pruned snapshot or unrelated histories", () =>
    Effect.gen(function* () {
      const { main, other } = repository({ "a.ts": lines(10) });
      write(main, "a.ts", lines(10).replace("line 5\n", "left 5\n"));
      const left = snapshot(main, "left");
      expect(
        yield* compare(
          main,
          { ref: left, authored: ["a.ts"] },
          { ref: "refs/t3/test/missing", authored: ["a.ts"] },
        ),
      ).toBeNull();
      // Same path, unrelated history: an orphan branch shares no merge base.
      must(other, "checkout", "-q", "--orphan", "unrelated");
      write(other, "a.ts", lines(10).replace("line 5\n", "right 5\n"));
      const right = snapshot(other, "unrelated");
      expect(
        yield* compare(main, { ref: left, authored: ["a.ts"] }, { ref: right, authored: ["a.ts"] }),
      ).toBeNull();
    }),
  );
});

describe("parseZeroContextDiff", () => {
  it("reads insertions as points between lines and binary files as whole", () => {
    const edits = parseZeroContextDiff(
      [
        "diff --git a/a.ts b/a.ts",
        "--- a/a.ts",
        "+++ b/a.ts",
        "@@ -3,0 +4,2 @@",
        "@@ -10,2 +12 @@",
        "diff --git a/img.png b/img.png",
        "Binary files a/img.png and b/img.png differ",
      ].join("\n"),
    );
    expect(edits.get("a.ts")).toEqual([
      { start: 3.5, end: 3.5 },
      { start: 10, end: 11 },
    ]);
    expect(edits.get("img.png")).toBe("whole");
  });
});
