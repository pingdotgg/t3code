import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { checkOutputs, collectGitFacts, parseShortStat, uncommittedFiles } from "./BoardFacts.ts";

/** A git that answers by its arguments; anything else fails as a missing parent would. */
const fakeGit = (answers: Record<string, string>) =>
  Layer.mock(GitVcsDriver.GitVcsDriver)({
    execute: (input) => {
      const stdout = answers[input.args.join(" ")];
      return Effect.succeed({
        exitCode: ChildProcessSpawner.ExitCode(stdout === undefined ? 128 : 0),
        stdout: stdout ?? "",
        stderr: "",
        stdoutTruncated: false,
        stderrTruncated: false,
      });
    },
  });

it.effect("measures work that began with the repository's first commit", () =>
  Effect.gen(function* () {
    const facts = yield* collectGitFacts({ cwd: "/repo", startedAt: "2026-11-30T00:00:00Z" });
    assert.deepStrictEqual(facts, {
      commits: ["b2", "a1"],
      diffStat: { files: 2, added: 9, removed: 0 },
    });
  }).pipe(
    Effect.provide(
      fakeGit({
        "log --since=2026-11-30T00:00:00Z --format=%h -n 50 HEAD": "b2\na1\n",
        "diff --shortstat 4b825dc642cb6eb9a060e54bf8d69288fbee4904 HEAD":
          " 2 files changed, 9 insertions(+)\n",
      }),
    ),
  ),
);

it.effect("lists the files a checkout has not committed", () =>
  Effect.gen(function* () {
    assert.deepStrictEqual(yield* uncommittedFiles("/repo"), ["src/calc.js", "test/new.test.js"]);
    assert.deepStrictEqual(yield* uncommittedFiles(undefined), []);
  }).pipe(
    Effect.provide(fakeGit({ "status --porcelain": " M src/calc.js\n?? test/new.test.js\n" })),
  ),
);

it("reads git's short diff stat", () => {
  assert.deepStrictEqual(parseShortStat(" 4 files changed, 212 insertions(+), 8 deletions(-)\n"), {
    files: 4,
    added: 212,
    removed: 8,
  });
  assert.deepStrictEqual(parseShortStat(" 1 file changed, 1 deletion(-)"), {
    files: 1,
    added: 0,
    removed: 1,
  });
  assert.strictEqual(parseShortStat(""), null);
});

it.effect("checks the reported outputs against the checkout", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-board-facts-" });
      yield* fs.makeDirectory(path.join(dir, "docs"));
      yield* fs.writeFileString(path.join(dir, "docs", "design.md"), "# Design\n");
      const outputs = yield* checkOutputs(
        [
          { path: "docs/design.md", doc: true },
          { path: "src/missing.ts", title: "The form" },
        ],
        dir,
      );
      assert.deepStrictEqual(outputs, [
        { path: path.join(dir, "docs", "design.md"), title: "design.md", doc: true, exists: true },
        { path: path.join(dir, "src", "missing.ts"), title: "The form", doc: false, exists: false },
      ]);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);
