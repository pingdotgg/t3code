import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { ProviderInstanceId } from "@t3tools/contracts";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import { makeFxAcpAdapterFlavor } from "./adapter.ts";
import { discoverFxSkills } from "./skills.ts";

describe("discoverFxSkills", () => {
  // fx 0.0.13 scans workspace roots from the workspace up to HOME, then
  // ~/.fx/skills, then home compatibility roots (src/builtins/skills.zig), and
  // lists ~/.fx/skills first, then workspace roots, then compatibility roots
  // in scan order (skillGroupRank in src/core/skills/skill_runtime.zig).
  it.effect("lists skills in fx's own order", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      // The workspace sits under the fake HOME, so the upward walk stops there.
      const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-fx-skills-home-" });
      const parent = path.join(home, "projects");
      const workspace = path.join(parent, "app");
      const writeSkill = (root: string, name: string) =>
        fileSystem
          .makeDirectory(path.join(root, name), { recursive: true })
          .pipe(
            Effect.andThen(
              fileSystem.writeFileString(
                path.join(root, name, "SKILL.md"),
                `---\nname: ${name}\ndescription: ${name} skill\n---\n\nBody.\n`,
              ),
            ),
          );
      yield* writeSkill(path.join(workspace, ".claude/skills"), "workspace-claude");
      yield* writeSkill(path.join(workspace, ".fx/skills"), "workspace-fx");
      yield* writeSkill(path.join(parent, ".agents/skills"), "parent-agents");
      yield* writeSkill(path.join(parent, "skills"), "parent-shared");
      yield* writeSkill(path.join(home, ".claude/skills"), "home-claude");
      yield* writeSkill(path.join(home, ".fx/skills"), "home-fx");
      // HOME is not a workspace ancestor, and ~/skills is no fx root.
      yield* writeSkill(path.join(home, "skills"), "home-shared");

      const skills = yield* discoverFxSkills({ cwd: workspace, environment: { HOME: home } });

      assert.deepEqual(
        skills.map((skill) => skill.name),
        [
          "home-fx",
          "workspace-fx",
          "parent-shared",
          "workspace-claude",
          "parent-agents",
          "home-claude",
        ],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("lists a tracked folder's skills last and sends one a message names", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-fx-skills-home-" });
      const cwd = path.join(home, "app");
      const tracked = path.join(home, "api");
      const write = Effect.fnUntraced(function* (root: string, name: string, body: string) {
        const directory = path.join(root, ".agents", "skills", name);
        yield* fileSystem.makeDirectory(directory, { recursive: true });
        const skillPath = path.join(directory, "SKILL.md");
        yield* fileSystem.writeFileString(skillPath, body);
        return skillPath;
      });
      yield* write(cwd, "review", "Own review.");
      yield* write(tracked, "review", "Shadowed review.");
      const release = yield* write(tracked, "release", "Release steps.");
      const environment = { HOME: home };
      const skills = yield* discoverFxSkills({ cwd, environment, extraRoots: [tracked] });
      assert.deepEqual(
        skills.map((skill) => skill.name),
        ["review", "release"],
      );

      const { rewriteUserText } = makeFxAcpAdapterFlavor(
        {
          instanceId: ProviderInstanceId.make("fx"),
          settings: { enabled: true, binaryPath: "fx", customModels: [] },
          environment,
          selfInvocation: yield* resolveSelfInvocation(),
        },
        fileSystem,
        path,
      );
      const rewrite = (text: string) =>
        rewriteUserText!(text, {
          runtimePolicy: { cwd, workspace: { folders: [], extraRoots: [tracked] } },
        } as unknown as Parameters<NonNullable<typeof rewriteUserText>>[1]);
      assert.equal(yield* rewrite("Use $review"), "Use $review");
      assert.equal(
        yield* rewrite("Use $release"),
        `Use $release\n\n<skill name="release" location="${release}">\nRelease steps.\n</skill>`,
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
