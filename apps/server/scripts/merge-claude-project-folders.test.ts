import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import type * as Scope from "effect/Scope";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";

import {
  applyClaudeFolderMerge,
  applyClaudeFolderMergeUndo,
  CLAUDE_FOLDER_NAME_LENGTH_THRESHOLD,
  checkClaudeFolders,
  claudeFolderMergeExitCode,
  encodeClaudeProjectFolderName,
  loadClaudeFolderMergeRules,
  planClaudeFolderMerge,
  planClaudeFolderMergeUndo,
  resolveClaudeFolderMergeMode,
} from "./merge-claude-project-folders.ts";

const OLD = 1577836800;

const fixtureFiles: Readonly<Record<string, string>> = {
  "-workspaces-repo/a.jsonl": "a\n",
  "-workspaces-repo/b.jsonl": "b\n",
  "-workspaces-repo/b/subagents/agent-1.jsonl": "agent\n",
  "-workspaces-repo/memory/MEMORY.md": "source memory\n",
  "-workspaces-repo/memory/notes.md": "notes\n",
  "-workspaces-repo--worktrees-x/c.jsonl": "c\n",
  "-home-vscode-workspaces-worktrees-repo-feat-y/d/tool-results/out.txt": "out\n",
  "-mnt-t3-state-caches-claude-title/title.json": "{}\n",
  "-Users-me-repo/memory/MEMORY.md": "target memory\n",
};

const walk = Effect.fn("walk")(function* (
  root: string,
  relative = "",
): Effect.fn.Return<
  ReadonlyArray<{ readonly relative: string; readonly directory: boolean }>,
  PlatformError.PlatformError,
  FileSystem.FileSystem
> {
  const fs = yield* FileSystem.FileSystem;
  const found: Array<{ relative: string; directory: boolean }> = [];
  for (const entry of yield* fs.readDirectoryEntries(`${root}/${relative}`)) {
    const child = relative === "" ? entry.name : `${relative}/${entry.name}`;
    if (entry.type === "Directory") {
      found.push({ relative: child, directory: true }, ...(yield* walk(root, child)));
    } else found.push({ relative: child, directory: false });
  }
  return found;
});

const snapshot = Effect.fn("snapshot")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const result: Record<string, string> = {};
  for (const entry of yield* walk(root)) {
    result[entry.relative] = entry.directory
      ? "<dir>"
      : yield* fs.readFileString(`${root}/${entry.relative}`);
  }
  return result;
});

const sessionFolders = Effect.fn("sessionFolders")(function* (projectsDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const byId = new Map<string, Array<string>>();
  for (const folder of yield* fs.readDirectory(projectsDir)) {
    for (const name of yield* fs.readDirectory(`${projectsDir}/${folder}`)) {
      if (!name.endsWith(".jsonl")) continue;
      const id = name.slice(0, -".jsonl".length);
      byId.set(id, [...(byId.get(id) ?? []), folder]);
    }
  }
  return byId;
});

const setMtimes = Effect.fn("setMtimes")(function* (root: string, when: number) {
  const fs = yield* FileSystem.FileSystem;
  for (const entry of yield* walk(root)) yield* fs.utimes(`${root}/${entry.relative}`, when, when);
  yield* fs.utimes(root, when, when);
});

const makeFixture = Effect.fn("makeFixture")(function* (files = fixtureFiles) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "claude-folder-merge-" });
  const projectsDir = path.join(root, "claude", "projects");
  for (const relative of Object.keys(files)) {
    const content = files[relative] ?? "";
    yield* fs.makeDirectory(path.dirname(path.join(projectsDir, relative)), { recursive: true });
    yield* fs.writeFileString(path.join(projectsDir, relative), content);
  }
  yield* setMtimes(projectsDir, OLD);
  const mapOne = path.join(root, "map-1.json");
  const mapTwo = path.join(root, "map-2.json");
  yield* fs.writeFileString(
    mapOne,
    JSON.stringify({ rules: [{ from: "/workspaces/repo", to: "/Users/me/repo" }] }),
  );
  yield* fs.writeFileString(
    mapTwo,
    JSON.stringify({
      rules: [{ from: "/home/vscode/workspaces/worktrees", to: "/Users/me/worktrees" }],
    }),
  );
  const rules = yield* loadClaudeFolderMergeRules([mapOne, mapTwo]);
  const sharedHome = path.join(root, "home", ".t3");
  const backupDir = path.join(root, "backup");
  const input = { projectsDir, rules, quietMinutes: 30 };
  return { root, projectsDir, rules, sharedHome, backupDir, input };
});

const tarEntries = Effect.fn("tarEntries")(function* (tarball: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const listing = yield* spawner.string(ChildProcess.make("tar", ["-tzf", tarball]));
  return new Set(listing.split("\n").map((line) => line.replace(/\/$/, "")));
});

const applyFixture = (fixture: Effect.Success<ReturnType<typeof makeFixture>>) =>
  applyClaudeFolderMerge(
    { ...fixture.input, backupDir: fixture.backupDir },
    { sharedHome: fixture.sharedHome },
  );

const targetNamed = (
  plan: Effect.Success<ReturnType<typeof planClaudeFolderMerge>>,
  name: string,
) => {
  const target = plan.targets.find((candidate) => candidate.target === name);
  assert.isDefined(target, name);
  return target!;
};

const liveTest = <E>(
  name: string,
  body: () => Effect.Effect<
    void,
    E,
    FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
  >,
) => it.live(name, () => body().pipe(Effect.provide(NodeServices.layer)));

it.layer(NodeServices.layer)("merge-claude-project-folders", (it) => {
  it.effect("dry run groups by target and changes nothing", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      yield* TestClock.setTime(Date.parse("2026-01-01T12:00:00Z"));
      const before = yield* snapshot(fixture.projectsDir);

      const plan = yield* planClaudeFolderMerge(fixture.input);

      assert.deepStrictEqual(
        plan.targets.map((target) => [target.target, target.targetExists]),
        [
          ["-Users-me-repo", true],
          ["-Users-me-repo--worktrees-x", false],
          ["-Users-me-worktrees-repo-feat-y", false],
        ],
      );
      const repo = targetNamed(plan, "-Users-me-repo").sources[0]!;
      assert.equal(repo.source, "-workspaces-repo");
      assert.deepStrictEqual(
        repo.moves.map((move) => [move.id, move.entries.map((entry) => entry.name)]),
        [
          ["a", ["a.jsonl"]],
          ["b", ["b.jsonl", "b"]],
        ],
      );
      assert.deepStrictEqual(repo.memory, [
        { file: "MEMORY.md", targetHasOne: true },
        { file: "notes.md", targetHasOne: false },
      ]);
      assert.deepStrictEqual(plan.unmapped, []);
      assert.isFalse(
        plan.targets.some((target) =>
          target.sources.some((source) => source.source.startsWith("-mnt-")),
        ),
      );
      assert.equal(claudeFolderMergeExitCode(plan), 2);
      assert.deepStrictEqual(yield* snapshot(fixture.projectsDir), before);
    }),
  );

  liveTest("apply backs up first, moves without copying, removes only emptied folders", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const fixture = yield* makeFixture();
      const { projectsDir } = fixture;
      const inodeBefore = yield* fs.stat(path.join(projectsDir, "-workspaces-repo", "a.jsonl"));

      const result = yield* applyFixture(fixture);

      assert.isDefined(result.backupPath);
      assert.isDefined(result.undoLogPath);
      const backupNames = (yield* fs.readDirectory(fixture.backupDir)).sort();
      assert.equal(backupNames.length, 2);
      const listing = yield* tarEntries(result.backupPath!);
      assert.isTrue(listing.has("-workspaces-repo/a.jsonl"));
      assert.isTrue(listing.has("-Users-me-repo/memory/MEMORY.md"));

      const folders = yield* sessionFolders(projectsDir);
      for (const [id, where] of folders) assert.equal(where.length, 1, id);
      assert.deepStrictEqual(folders.get("a"), ["-Users-me-repo"]);
      assert.deepStrictEqual(folders.get("c"), ["-Users-me-repo--worktrees-x"]);
      assert.isTrue(yield* fs.exists(path.join(projectsDir, "-Users-me-repo", "b", "subagents")));
      assert.isTrue(
        yield* fs.exists(
          path.join(projectsDir, "-Users-me-worktrees-repo-feat-y", "d", "tool-results", "out.txt"),
        ),
      );
      const inodeAfter = yield* fs.stat(path.join(projectsDir, "-Users-me-repo", "a.jsonl"));
      assert.deepStrictEqual(inodeAfter.ino, inodeBefore.ino);

      assert.isFalse(yield* fs.exists(path.join(projectsDir, "-workspaces-repo--worktrees-x")));
      assert.isFalse(
        yield* fs.exists(path.join(projectsDir, "-home-vscode-workspaces-worktrees-repo-feat-y")),
      );
      assert.deepStrictEqual(yield* fs.readDirectory(path.join(projectsDir, "-workspaces-repo")), [
        "memory",
      ]);
      assert.equal(result.check.exitCode, 2);

      const log = JSON.parse(yield* fs.readFileString(result.undoLogPath!)) as {
        moves: Array<{ from: string; to: string }>;
        createdFolders: Array<string>;
        removedFolders: Array<string>;
      };
      assert.equal(log.moves.length, 5);
      assert.deepStrictEqual(log.createdFolders.map((folder) => path.basename(folder)).sort(), [
        "-Users-me-repo--worktrees-x",
        "-Users-me-worktrees-repo-feat-y",
      ]);
      assert.deepStrictEqual(log.removedFolders.map((folder) => path.basename(folder)).sort(), [
        "-home-vscode-workspaces-worktrees-repo-feat-y",
        "-workspaces-repo--worktrees-x",
      ]);
    }),
  );

  liveTest("never overwrites an existing session and never splits one", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const fixture = yield* makeFixture({
        ...fixtureFiles,
        "-Users-me-repo/a.jsonl": "different\n",
        "-Users-me-repo/b/keep.txt": "keep\n",
      });
      const { projectsDir } = fixture;
      const targetBefore = yield* snapshot(path.join(projectsDir, "-Users-me-repo"));
      const sourceBefore = yield* snapshot(path.join(projectsDir, "-workspaces-repo"));

      const result = yield* applyFixture(fixture);

      const repo = targetNamed(result.plan, "-Users-me-repo").sources[0]!;
      assert.deepStrictEqual(
        repo.conflicts.map((conflict) => conflict.id),
        ["a", "b"],
      );
      assert.deepStrictEqual(
        yield* snapshot(path.join(projectsDir, "-Users-me-repo")),
        targetBefore,
      );
      assert.deepStrictEqual(
        yield* snapshot(path.join(projectsDir, "-workspaces-repo")),
        sourceBefore,
      );
      assert.isTrue(
        yield* fs.exists(path.join(projectsDir, "-Users-me-repo--worktrees-x", "c.jsonl")),
      );
      assert.isTrue(
        yield* fs.exists(path.join(projectsDir, "-Users-me-worktrees-repo-feat-y", "d")),
      );
      assert.deepStrictEqual(
        result.check.duplicates.map((duplicate) => duplicate.id),
        ["a"],
      );
      assert.equal(result.check.exitCode, 3);
    }),
  );

  it.effect("skips sessions with a recent write anywhere under them", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const fixture = yield* makeFixture();
      const now = Date.parse("2026-01-01T12:00:00Z");
      yield* TestClock.setTime(now);
      const recent = (now - 5 * 60_000) / 1000;
      for (const relative of [
        "-workspaces-repo/a.jsonl",
        "-home-vscode-workspaces-worktrees-repo-feat-y/d/tool-results/out.txt",
      ]) {
        yield* fs.utimes(path.join(fixture.projectsDir, relative), recent, recent);
      }

      const plan = yield* planClaudeFolderMerge(fixture.input);

      const repo = targetNamed(plan, "-Users-me-repo").sources[0]!;
      assert.deepStrictEqual(
        repo.recent.map((item) => item.id),
        ["a"],
      );
      assert.deepStrictEqual(
        repo.moves.map((move) => move.id),
        ["b"],
      );
      const worktree = targetNamed(plan, "-Users-me-worktrees-repo-feat-y").sources[0]!;
      assert.deepStrictEqual(
        worktree.recent.map((item) => item.id),
        ["d"],
      );
      assert.deepStrictEqual(worktree.moves, []);
      assert.equal(claudeFolderMergeExitCode(plan), 3);
    }),
  );

  liveTest("check reports each leftover state with the right exit code", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const fixture = yield* makeFixture();
      const { projectsDir } = fixture;

      assert.equal((yield* checkClaudeFolders(fixture.input)).exitCode, 3);
      const notMerged = yield* checkClaudeFolders(fixture.input);
      assert.isTrue(notMerged.remaining.some((folder) => folder.status === "not-merged"));

      yield* applyFixture(fixture);
      assert.equal((yield* checkClaudeFolders(fixture.input)).exitCode, 2);

      yield* fs.remove(path.join(projectsDir, "-workspaces-repo"), { recursive: true });
      assert.equal((yield* checkClaudeFolders(fixture.input)).exitCode, 0);

      for (const unmapped of [
        "-workspaces-other",
        "-home-vscode--t3-worktrees-repo-feat-z",
        "-mnt-t3-state-worktrees-repo-feat-z",
      ]) {
        yield* fs.makeDirectory(path.join(projectsDir, unmapped));
        assert.equal((yield* checkClaudeFolders(fixture.input)).exitCode, 3, unmapped);
        yield* fs.remove(path.join(projectsDir, unmapped));
        assert.equal((yield* checkClaudeFolders(fixture.input)).exitCode, 0, unmapped);
      }

      yield* fs.makeDirectory(path.join(projectsDir, "-Users-me-other"));
      yield* fs.writeFileString(path.join(projectsDir, "-Users-me-other", "z.jsonl"), "z\n");
      yield* fs.writeFileString(path.join(projectsDir, "-Users-me-repo", "z.jsonl"), "z\n");
      const duplicated = yield* checkClaudeFolders(fixture.input);
      assert.equal(duplicated.exitCode, 3);
      assert.deepStrictEqual(
        duplicated.duplicates.map((duplicate) => duplicate.id),
        ["z"],
      );
    }),
  );

  liveTest("undo round trip puts every session back in its original folder, in only one", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const fixture = yield* makeFixture();
      const { projectsDir } = fixture;
      const original = yield* sessionFolders(projectsDir);
      const before = yield* snapshot(projectsDir);

      const applied = yield* applyFixture(fixture);
      const movedA = path.join(projectsDir, "-Users-me-repo", "a.jsonl");
      yield* fs.writeFileString(movedA, "a\nappended\n");
      const future = (yield* Clock.currentTimeMillis) / 1000 + 60;
      yield* fs.utimes(movedA, future, future);
      yield* fs.writeFileString(path.join(projectsDir, "-Users-me-repo", "z.jsonl"), "z\n");

      const preview = yield* planClaudeFolderMergeUndo(applied.undoLogPath!);
      assert.isFalse(yield* fs.exists(preview.setAsideDir));
      assert.isTrue(yield* fs.exists(path.join(projectsDir, "-Users-me-repo", "z.jsonl")));

      const undone = yield* applyClaudeFolderMergeUndo(applied.undoLogPath!);

      assert.isFalse(undone.setAsideDir.startsWith(`${projectsDir}${path.sep}`));
      assert.equal(path.dirname(undone.setAsideDir), path.dirname(projectsDir));
      assert.deepStrictEqual(yield* snapshot(projectsDir), {
        ...before,
        "-Users-me-repo/z.jsonl": "z\n",
      });
      const restored = yield* sessionFolders(projectsDir);
      for (const [id, folders] of original) {
        assert.deepStrictEqual(restored.get(id), folders, id);
      }
      for (const [id, folders] of restored) assert.equal(folders.length, 1, id);
      assert.deepStrictEqual(restored.get("z"), ["-Users-me-repo"]);
      assert.deepStrictEqual(undone.duplicates, []);

      const appended = undone.leftSetAside.find((left) => left.path.endsWith("a.jsonl"));
      assert.isDefined(appended);
      assert.isTrue(appended!.changedSinceApply);
      assert.equal(yield* fs.readFileString(appended!.path), "a\nappended\n");
    }),
  );

  it.effect(
    "refuses a bad flag mix, a bad backup dir and an existing tarball without writing",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const fixture = yield* makeFixture();
        const { projectsDir } = fixture;
        const before = yield* snapshot(projectsDir);

        const usage = yield* Effect.flip(
          resolveClaudeFolderMergeMode({
            map: ["map.json"],
            apply: true,
            backupDir: undefined,
            check: false,
            undo: undefined,
            quietMinutes: 30,
          }),
        );
        assert.equal(usage._tag, "ClaudeFolderMergeUsageError");

        const refusals = [
          path.join(projectsDir, "backup"),
          path.join(fixture.sharedHome, "backup"),
        ];
        for (const backupDir of refusals) {
          const error = yield* Effect.flip(
            applyClaudeFolderMerge(
              { ...fixture.input, backupDir },
              { sharedHome: fixture.sharedHome },
            ),
          );
          assert.equal(error._tag, "ClaudeFolderMergeBackupDirError", backupDir);
          assert.isFalse(yield* fs.exists(backupDir), backupDir);
        }

        yield* TestClock.setTime(Date.parse("2026-01-01T12:00:00Z"));
        yield* fs.makeDirectory(fixture.backupDir);
        yield* fs.writeFileString(
          path.join(fixture.backupDir, "claude-folder-merge-2026-01-01T12-00-00-000Z.tar.gz"),
          "existing",
        );
        const exists = yield* Effect.flip(applyFixture(fixture));
        assert.equal(exists._tag, "ClaudeFolderMergeOutputExistsError");
        assert.deepStrictEqual(yield* fs.readDirectory(fixture.backupDir), [
          "claude-folder-merge-2026-01-01T12-00-00-000Z.tar.gz",
        ]);
        assert.deepStrictEqual(yield* snapshot(projectsDir), before);
      }),
  );

  it.effect("leaves folders with names too long to map alone and asks for attention", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const longTo = `/Users/me/${"x".repeat(CLAUDE_FOLDER_NAME_LENGTH_THRESHOLD)}`;
      assert.isAbove(
        encodeClaudeProjectFolderName(longTo).length,
        CLAUDE_FOLDER_NAME_LENGTH_THRESHOLD,
      );

      const plan = yield* planClaudeFolderMerge({
        ...fixture.input,
        rules: [{ from: "/workspaces/repo", to: longTo }],
      });

      assert.deepStrictEqual(plan.longNames, ["-workspaces-repo", "-workspaces-repo--worktrees-x"]);
      assert.deepStrictEqual(plan.targets, []);
      assert.equal(claudeFolderMergeExitCode(plan), 3);
    }),
  );

  it.effect("a sibling repo whose session cwd no rule covers is unmapped, not merged", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture({
        "-workspaces-t3code/a.jsonl": "a\n",
        "-workspaces-t3code-docs/s.jsonl": `${JSON.stringify({ type: "user", cwd: "/workspaces/t3code-docs" })}\n`,
      });

      const plan = yield* planClaudeFolderMerge({
        ...fixture.input,
        rules: [{ from: "/workspaces/t3code", to: "/Users/me/t3code" }],
      });

      assert.deepStrictEqual(
        plan.targets.map((target) => [
          target.target,
          target.sources.map((source) => source.source),
        ]),
        [["-Users-me-t3code", ["-workspaces-t3code"]]],
      );
      assert.deepStrictEqual(plan.unmapped, ["-workspaces-t3code-docs"]);
    }),
  );

  it.effect("a nested tool-input cwd does not hide the session's top-level cwd", () =>
    Effect.gen(function* () {
      const line = JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "tool_use", input: { cwd: "/workspaces/t3code-docs" } }] },
        cwd: "/workspaces/t3code/docs",
      });
      const fixture = yield* makeFixture({ "-workspaces-t3code-docs/s.jsonl": `${line}\n` });

      const plan = yield* planClaudeFolderMerge({
        ...fixture.input,
        rules: [{ from: "/workspaces/t3code", to: "/Users/me/t3code" }],
      });

      assert.deepStrictEqual(
        plan.targets.map((target) => [
          target.target,
          target.sources.map((source) => source.source),
        ]),
        [["-Users-me-t3code-docs", ["-workspaces-t3code-docs"]]],
      );
      assert.deepStrictEqual(plan.unmapped, []);
    }),
  );

  it.effect("the cwd comes from a later session file when the first has none", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture({
        "-workspaces-t3code-docs/a.jsonl": `${JSON.stringify({ type: "summary" })}\n`,
        "-workspaces-t3code-docs/b.jsonl": `${JSON.stringify({ type: "user", cwd: "/workspaces/t3code-docs" })}\n`,
      });

      const plan = yield* planClaudeFolderMerge({
        ...fixture.input,
        rules: [{ from: "/workspaces/t3code", to: "/Users/me/t3code" }],
      });

      assert.deepStrictEqual(plan.targets, []);
      assert.deepStrictEqual(plan.unmapped, ["-workspaces-t3code-docs"]);
    }),
  );

  it.effect("a prefix-matched folder whose cwd no rule covers fails the check by any name", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture({
        "-home-node-repo-docs/s.jsonl": `${JSON.stringify({ type: "user", cwd: "/home/node/repo-docs" })}\n`,
      });
      const input = {
        ...fixture.input,
        rules: [{ from: "/home/node/repo", to: "/Users/me/repo" }],
      };

      const plan = yield* planClaudeFolderMerge(input);
      assert.deepStrictEqual(plan.targets, []);
      assert.deepStrictEqual(plan.unmapped, ["-home-node-repo-docs"]);

      const check = yield* checkClaudeFolders(input);
      assert.equal(check.exitCode, 3);
      assert.deepStrictEqual(
        check.remaining.map((folder) => [folder.folder, folder.status]),
        [["-home-node-repo-docs", "attention"]],
      );
    }),
  );

  it.effect("a cwd written before a message longer than the read head still settles the rule", () =>
    Effect.gen(function* () {
      const line = JSON.stringify({
        type: "user",
        cwd: "/workspaces/t3code-docs",
        message: { content: "x".repeat(70 * 1024) },
      });
      const fixture = yield* makeFixture({ "-workspaces-t3code-docs/s.jsonl": `${line}\n` });

      const plan = yield* planClaudeFolderMerge({
        ...fixture.input,
        rules: [{ from: "/workspaces/t3code", to: "/Users/me/t3code" }],
      });

      assert.deepStrictEqual(plan.targets, []);
      assert.deepStrictEqual(plan.unmapped, ["-workspaces-t3code-docs"]);
    }),
  );

  it.effect("a mapped folder with sessions to move fails the check whatever its name", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture({ "-home-node-repo/a.jsonl": "a\n" });
      yield* TestClock.setTime(Date.parse("2026-01-01T12:00:00Z"));
      const input = {
        ...fixture.input,
        rules: [{ from: "/home/node/repo", to: "/Users/me/repo" }],
      };

      const check = yield* checkClaudeFolders(input);

      assert.equal(check.exitCode, 3);
      assert.deepStrictEqual(
        check.remaining.map((folder) => [folder.folder, folder.status, folder.reasons]),
        [["-home-node-repo", "not-merged", ["1 session(s) still to move"]]],
      );
    }),
  );

  it.effect("an identity rule does not make a folder under its path unmapped", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture({
        "-Users-me-repo-docs/s.jsonl": `${JSON.stringify({ type: "user", cwd: "/Users/me/repo/docs" })}\n`,
        "-workspaces-repo/a.jsonl": "a\n",
      });
      const input = {
        ...fixture.input,
        rules: [
          { from: "/Users/me/repo", to: "/Users/me/repo" },
          { from: "/workspaces/repo", to: "/Users/me/repo" },
        ],
      };

      const plan = yield* planClaudeFolderMerge(input);

      assert.deepStrictEqual(plan.unmapped, []);
      assert.deepStrictEqual(
        plan.targets.map((target) => [
          target.target,
          target.sources.map((source) => source.source),
        ]),
        [["-Users-me-repo", ["-workspaces-repo"]]],
      );

      const sibling = yield* makeFixture({
        "-workspaces-repo-shared/s.jsonl": `${JSON.stringify({ type: "user", cwd: "/workspaces/repo-shared" })}\n`,
        "-workspaces-shared/t.jsonl": "t\n",
      });
      const siblingPlan = yield* planClaudeFolderMerge({
        ...sibling.input,
        rules: [
          { from: "/workspaces/repo", to: "/Users/me/repo" },
          { from: "/workspaces/repo-shared", to: "/workspaces/repo-shared" },
          { from: "/workspaces/shared", to: "/workspaces/shared" },
        ],
      });
      assert.deepStrictEqual(siblingPlan.unmapped, []);
      assert.deepStrictEqual(siblingPlan.targets, []);
    }),
  );

  liveTest("undo with a deleted tarball fails, lists the moves and changes nothing", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const fixture = yield* makeFixture();
      const applied = yield* applyFixture(fixture);
      yield* fs.remove(applied.backupPath!);
      const after = yield* snapshot(fixture.projectsDir);

      const error = yield* Effect.flip(applyClaudeFolderMergeUndo(applied.undoLogPath!));

      assert.equal(error._tag, "ClaudeFolderMergeUndoBackupMissingError");
      assert.include(error.message, "a.jsonl");
      assert.include(error.message, " -> ");
      assert.deepStrictEqual(yield* snapshot(fixture.projectsDir), after);
      assert.deepStrictEqual(
        (yield* fs.readDirectory(fixture.root)).filter((name) => name.includes("restore")),
        [],
      );
    }),
  );
});
