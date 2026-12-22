import * as NodeOS from "node:os";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";

import {
  cursorSlashSkillNames,
  discoverCursorSkills,
  hasCursorSkillMention,
  probeCursorSkills,
  rewriteCursorSkillMentions,
} from "./skills.ts";

const runNode = <A, E>(
  effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Scope.Scope>,
) => effect.pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.runPromise);

describe("Cursor skills", () => {
  it("discovers project, user, then built-in skills by precedence", async () =>
    await runNode(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const userHome = yield* fileSystem
          .makeTempDirectoryScoped({
            directory: NodeOS.tmpdir(),
            prefix: "cursor-skills-home-",
          })
          .pipe(Effect.flatMap((directory) => fileSystem.realPath(directory)));
        const workspace = yield* fileSystem
          .makeTempDirectoryScoped({
            directory: NodeOS.tmpdir(),
            prefix: "cursor-skills-workspace-",
          })
          .pipe(Effect.flatMap((directory) => fileSystem.realPath(directory)));
        const writeSkill = Effect.fn("writeCursorSkill")(function* (
          root: string,
          name: string,
          contents: string,
        ) {
          const skillDirectory = path.join(root, name);
          yield* fileSystem.makeDirectory(skillDirectory, { recursive: true });
          yield* fileSystem.writeFileString(path.join(skillDirectory, "SKILL.md"), contents);
        });

        yield* writeSkill(
          path.join(userHome, ".cursor", "skills"),
          "review",
          "---\ndescription: user review\n---\n",
        );
        yield* writeSkill(
          path.join(workspace, ".agents", "skills", "nested"),
          "review",
          "---\nname: Review changes\ndescription: project review\n---\n",
        );
        yield* writeSkill(
          path.join(workspace, ".cursor", "skills"),
          "internal",
          "---\nuser-invocable: false\n---\n",
        );
        yield* writeSkill(
          path.join(workspace, ".cursor", "skills"),
          "oversized",
          "x".repeat(1_000_001),
        );
        const builtinRoot = path.join(userHome, ".cursor", "skills-cursor");
        yield* writeSkill(builtinRoot, "loop", "---\ndescription: builtin loop\n---\n");
        yield* writeSkill(builtinRoot, "review", "---\ndescription: builtin review\n---\n");
        yield* writeSkill(builtinRoot, "ide-only", "---\nmetadata:\n  surfaces:\n    - ide\n---\n");
        yield* fileSystem.makeDirectory(path.join(userHome, ".codex"), { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(userHome, ".codex", "skills"),
          "not a directory",
        );

        const skills = yield* discoverCursorSkills(workspace, { HOME: userHome });
        expect(skills).toEqual([
          {
            name: "internal",
            path: path.join(workspace, ".cursor", "skills", "internal", "SKILL.md"),
            scope: "project",
            enabled: true,
            userInvocable: false,
          },
          {
            name: "loop",
            description: "builtin loop",
            path: path.join(builtinRoot, "loop", "SKILL.md"),
            scope: "system",
            enabled: true,
          },
          {
            name: "oversized",
            path: path.join(workspace, ".cursor", "skills", "oversized", "SKILL.md"),
            scope: "project",
            enabled: true,
          },
          {
            name: "review",
            displayName: "Review changes",
            description: "project review",
            path: path.join(workspace, ".agents", "skills", "nested", "review", "SKILL.md"),
            scope: "project",
            enabled: true,
          },
        ]);
        expect(
          (yield* probeCursorSkills(workspace, { HOME: userHome }).pipe(Effect.result))._tag,
        ).toBe("Failure");
      }),
    ));

  it.skipIf(!symlinksSupported)(
    "follows the first in-root alias and treats outside skills as package boundaries",
    async () =>
      await runNode(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const userHome = yield* fileSystem.makeTempDirectoryScoped({
            directory: NodeOS.tmpdir(),
            prefix: "cursor-skills-home-",
          });
          const workspace = yield* fileSystem
            .makeTempDirectoryScoped({
              directory: NodeOS.tmpdir(),
              prefix: "cursor-skills-workspace-",
            })
            .pipe(Effect.flatMap((directory) => fileSystem.realPath(directory)));
          const library = yield* fileSystem.makeTempDirectoryScoped({
            directory: NodeOS.tmpdir(),
            prefix: "cursor-skills-library-",
          });
          const writeSkill = Effect.fn("writeCursorSkill")(function* (
            directory: string,
            contents: string,
          ) {
            yield* fileSystem.makeDirectory(directory, { recursive: true });
            yield* fileSystem.writeFileString(path.join(directory, "SKILL.md"), contents);
          });

          yield* writeSkill(path.join(library, "shared-review"), "---\ndescription: shared\n---\n");
          yield* writeSkill(path.join(library, "shared-review", "hidden"), "---\n---\n");
          const root = path.join(workspace, ".cursor", "skills");
          const collection = path.join(root, "collection");
          yield* writeSkill(path.join(collection, "nested"), "Nested skill");
          yield* fileSystem.symlink(collection, path.join(root, "alias"));
          yield* fileSystem.symlink(path.join(collection, "nested"), path.join(root, "copy"));
          yield* fileSystem.symlink(path.join(library, "shared-review"), path.join(root, "review"));

          const skills = yield* discoverCursorSkills(workspace, { HOME: userHome });
          expect(skills).toEqual([
            {
              name: "nested",
              path: path.join(root, "alias", "nested", "SKILL.md"),
              scope: "project",
              enabled: true,
            },
            {
              name: "review",
              description: "shared",
              path: path.join(root, "review", "SKILL.md"),
              scope: "project",
              enabled: true,
            },
          ]);
          expect(
            (yield* probeCursorSkills(workspace, { HOME: userHome }).pipe(Effect.result))._tag,
          ).toBe("Success");
        }),
      ),
  );

  it("discovers ancestor skills up to the Git root with closer directories taking precedence", async () =>
    await runNode(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const outer = yield* fileSystem
          .makeTempDirectoryScoped({
            directory: NodeOS.tmpdir(),
            prefix: "cursor-skills-monorepo-",
          })
          .pipe(Effect.flatMap((directory) => fileSystem.realPath(directory)));
        const userHome = path.join(outer, "home");
        const repoRoot = path.join(outer, "repo");
        const groupDir = path.join(repoRoot, "packages", "group");
        const workspace = path.join(groupDir, "app");
        const worktreeRoot = path.join(outer, "worktree");
        const worktreeWorkspace = path.join(worktreeRoot, "services", "app");
        const writeSkill = Effect.fn("writeCursorSkill")(function* (
          root: string,
          name: string,
          contents: string,
        ) {
          const skillDirectory = path.join(root, name);
          yield* fileSystem.makeDirectory(skillDirectory, { recursive: true });
          yield* fileSystem.writeFileString(path.join(skillDirectory, "SKILL.md"), contents);
        });

        yield* fileSystem.makeDirectory(path.join(repoRoot, ".git"), { recursive: true });
        yield* fileSystem.makeDirectory(workspace, { recursive: true });
        yield* fileSystem.makeDirectory(worktreeWorkspace, { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(worktreeRoot, ".git"),
          "gitdir: ../repo/.git/worktrees/wt\n",
        );

        yield* writeSkill(
          path.join(outer, ".agents", "skills"),
          "outside-repo",
          "---\ndescription: outside\n---\n",
        );
        yield* writeSkill(
          path.join(repoRoot, ".agents", "skills"),
          "repo-skill",
          "---\ndescription: repo root skill\n---\n",
        );
        yield* writeSkill(
          path.join(repoRoot, ".cursor", "skills"),
          "shared",
          "---\ndescription: repo root shared\n---\n",
        );
        yield* writeSkill(
          path.join(groupDir, ".agents", "skills"),
          "group-only",
          "---\ndescription: group skill\n---\n",
        );
        yield* writeSkill(
          path.join(workspace, ".agents", "skills"),
          "shared",
          "---\ndescription: workspace shared\n---\n",
        );
        yield* writeSkill(
          path.join(worktreeRoot, ".agents", "skills"),
          "worktree-root",
          "---\ndescription: worktree root skill\n---\n",
        );

        const skills = yield* discoverCursorSkills(workspace, { HOME: userHome });
        expect(skills).toEqual([
          {
            name: "group-only",
            description: "group skill",
            path: path.join(groupDir, ".agents", "skills", "group-only", "SKILL.md"),
            scope: "project",
            enabled: true,
          },
          {
            name: "repo-skill",
            description: "repo root skill",
            path: path.join(repoRoot, ".agents", "skills", "repo-skill", "SKILL.md"),
            scope: "project",
            enabled: true,
          },
          {
            name: "shared",
            description: "workspace shared",
            path: path.join(workspace, ".agents", "skills", "shared", "SKILL.md"),
            scope: "project",
            enabled: true,
          },
        ]);

        const worktreeSkills = yield* discoverCursorSkills(worktreeWorkspace, { HOME: userHome });
        expect(worktreeSkills).toEqual([
          {
            name: "worktree-root",
            description: "worktree root skill",
            path: path.join(worktreeRoot, ".agents", "skills", "worktree-root", "SKILL.md"),
            scope: "project",
            enabled: true,
          },
        ]);
      }),
    ));

  it("rewrites only discovered skill mentions into Cursor slash invocations", () => {
    expect(hasCursorSkillMention("use $Review_Pr:V2 here")).toBe(true);
    expect(hasCursorSkillMention("please $review this")).toBe(true);
    expect(
      rewriteCursorSkillMentions("use $review, keep $HOME and 5$review", new Set(["review"])),
    ).toBe("use /review, keep $HOME and 5$review");
    expect(rewriteCursorSkillMentions("please $review this", new Set(["review"]))).toBe(
      "please /review this",
    );
    const rewritten = rewriteCursorSkillMentions("请用，$review。", new Set(["review"]));
    expect(rewritten).toBe("请用，/review。");
    expect(cursorSlashSkillNames(rewritten)).toEqual(new Set(["review"]));
  });
});
