import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  ensureOutsideSharedHome,
  mapStoredPath,
  rewriteContainerPath,
  validateContainerPathMap,
} from "./containerMigrationPaths.ts";

const rule = (from: string, to: string) => ({ from, to });

it.layer(NodeServices.layer)("containerMigrationPaths", (it) => {
  it.effect("rewrites with the longest segment-wise match", () =>
    Effect.sync(() => {
      const rules = [
        rule("/workspaces", "/Users/me/a"),
        rule("/workspaces/repo", "/Users/me/repo"),
        rule("/workspaces/repo/deep", "/Users/me/deep"),
      ];
      const cases: ReadonlyArray<readonly [string, string | undefined]> = [
        ["/workspaces/repo/x", "/Users/me/repo/x"],
        ["/workspaces/repo/deep/y", "/Users/me/deep/y"],
        ["/workspaces/repo", "/Users/me/repo"],
        ["/workspaces/repo-old/x", "/Users/me/a/repo-old/x"],
        ["/workspaces", "/Users/me/a"],
        ["/elsewhere/x", undefined],
      ];
      for (const [value, expected] of cases) {
        assert.equal(rewriteContainerPath(rules, value)?.rewritten, expected, value);
      }
      assert.equal(
        rewriteContainerPath(
          [rule("/workspaces/repo", "/Users/me/repo")],
          "/workspaces/repo-old/x",
        ),
        undefined,
      );
      assert.deepStrictEqual(
        rewriteContainerPath(rules, "/workspaces/repo/x")?.rule,
        rule("/workspaces/repo", "/Users/me/repo"),
      );
    }),
  );

  it.effect("an identity rule marks a same-path folder and never rewrites", () =>
    Effect.sync(() => {
      const rules = [
        rule("/Users/me/repo", "/Users/me/repo"),
        rule("/workspaces/repo", "/Users/me/repo"),
      ];
      const reversed = rules.map((forward) => rule(forward.to, forward.from));

      assert.equal(rewriteContainerPath(rules, "/Users/me/repo/x"), undefined);
      assert.equal(
        rewriteContainerPath(rules, "/workspaces/repo/x")?.rewritten,
        "/Users/me/repo/x",
      );
      assert.equal(
        rewriteContainerPath(reversed, "/Users/me/repo/x")?.rewritten,
        "/workspaces/repo/x",
      );
      assert.equal(mapStoredPath(rules, "/Users/me/repo/x")?.rewritten, "/Users/me/repo/x");
      assert.equal(mapStoredPath(rules, "/workspaces/repo/x")?.rewritten, "/Users/me/repo/x");
      assert.equal(mapStoredPath(rules, "/elsewhere/x"), undefined);
    }),
  );

  it.effect("a stored Mac path is classified by the longest 'to'", () =>
    Effect.sync(() => {
      const inner = rule("/workspaces/deep", "/Users/me/repo/deep");
      const rules = [rule("/workspaces/repo", "/Users/me/repo"), inner];

      assert.deepStrictEqual(mapStoredPath(rules, "/Users/me/repo/deep/x"), {
        rule: inner,
        rewritten: "/Users/me/repo/deep/x",
      });
      assert.equal(mapStoredPath(rules, "/Users/me/repo/x")?.rule.from, "/workspaces/repo");
    }),
  );

  it.effect("validates the map", () =>
    Effect.sync(() => {
      assert.deepStrictEqual(
        validateContainerPathMap([
          rule("/workspaces/repo", "/Users/me/repo"),
          rule("/home/vscode/repo", "/Users/me/repo"),
          rule("/mnt/t3-state/worktrees", "/Users/me/worktrees"),
        ]),
        [],
      );
      assert.deepStrictEqual(
        validateContainerPathMap([
          rule("/Users/me/repo", "/Users/me/repo"),
          rule("/workspaces/repo", "/Users/me/repo"),
        ]),
        [],
      );
      const bad: ReadonlyArray<readonly [string, ReadonlyArray<ReturnType<typeof rule>>]> = [
        ["relative from", [rule("workspaces/repo", "/Users/me/repo")]],
        ["trailing slash", [rule("/workspaces/repo/", "/Users/me/repo")]],
        ["root", [rule("/", "/Users/me/repo")]],
        ["dot-dot", [rule("/workspaces/../repo", "/Users/me/repo")]],
        [
          "duplicate from",
          [rule("/workspaces/repo", "/Users/me/a"), rule("/workspaces/repo", "/Users/me/b")],
        ],
        ["to under from", [rule("/workspaces", "/workspaces/mac")]],
        ["from under to", [rule("/Users/me/repo/inner", "/Users/me/repo")]],
        [
          "identity under a rewriting from",
          [rule("/workspaces/shared", "/workspaces/shared"), rule("/workspaces", "/Users/me/ws")],
        ],
        ["no rules", []],
      ];
      for (const [label, rules] of bad) {
        assert.equal(validateContainerPathMap(rules).length, 1, label);
      }
    }),
  );

  it.effect("refuses targets inside the shared home, even through symlinks", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "container-paths-guard-" });
      const sharedHome = path.join(root, "home", ".t3");
      const sibling = path.join(root, "work");
      yield* fs.makeDirectory(sharedHome, { recursive: true });
      yield* fs.makeDirectory(sibling, { recursive: true });
      yield* fs.symlink(sharedHome, path.join(sibling, "link"));

      const inside = yield* ensureOutsideSharedHome(path.join(sharedHome, "userdata", "x.json"), {
        role: "plan-out",
        sharedHome,
      }).pipe(Effect.flip);
      assert.equal(inside._tag, "ContainerMigrationSharedHomeError");

      const throughLink = yield* ensureOutsideSharedHome(
        path.join(sibling, "link", "new-repo", "new-dir"),
        { role: "worktree-target", sharedHome },
      ).pipe(Effect.flip);
      assert.equal(throughLink._tag, "ContainerMigrationSharedHomeError");

      yield* ensureOutsideSharedHome(path.join(sibling, "new-repo", "new-dir"), {
        role: "worktree-target",
        sharedHome,
      });
    }),
  );
});
