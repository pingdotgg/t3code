import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { discoverKiroSkills, parseKiroSkillMetadata } from "./skills.ts";

describe("discoverKiroSkills", () => {
  it.effect("lists workspace, then global skills, with .kiro winning over .agents", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-kiro-skills-home-" });
      const workspace = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-kiro-skills-ws-" });
      const writeSkill = (root: string, folder: string, description: string, name = folder) =>
        fileSystem
          .makeDirectory(path.join(root, folder), { recursive: true })
          .pipe(
            Effect.andThen(
              fileSystem.writeFileString(
                path.join(root, folder, "SKILL.md"),
                `---\nname: ${name}\ndescription: ${description}\n---\n\nBody.\n`,
              ),
            ),
          );
      yield* writeSkill(path.join(workspace, ".kiro/skills"), "deploy", "workspace kiro");
      yield* writeSkill(path.join(workspace, ".agents/skills"), "deploy", "workspace agents");
      yield* writeSkill(path.join(workspace, ".agents/skills"), "lint", "workspace agents");
      yield* writeSkill(path.join(home, ".kiro/skills"), "lint", "global kiro");
      yield* writeSkill(path.join(home, ".kiro/skills"), "commit", "global kiro");
      yield* writeSkill(path.join(home, ".agents/skills"), "commit", "global agents");
      yield* writeSkill(path.join(home, ".agents/skills"), "folder-name", "renamed", "research");
      // Not a skill: no SKILL.md, a hidden folder, and a stray file.
      yield* fileSystem.makeDirectory(path.join(home, ".agents/skills/empty"), { recursive: true });
      yield* writeSkill(path.join(home, ".agents/skills"), ".archive", "hidden");
      yield* fileSystem.writeFileString(path.join(home, ".agents/skills/README.md"), "notes");

      const skills = yield* discoverKiroSkills({ cwd: workspace, home });

      assert.deepEqual(
        skills.map(({ name, description, scope }) => ({ name, description, scope })),
        [
          { name: "deploy", description: "workspace kiro", scope: "project" },
          { name: "lint", description: "workspace agents", scope: "project" },
          { name: "commit", description: "global kiro", scope: "user" },
          { name: "research", description: "renamed", scope: "user" },
        ],
      );
      assert.strictEqual(skills[3]?.path, path.join(home, ".agents/skills/folder-name/SKILL.md"));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("returns no skills when no root exists", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const empty = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-kiro-skills-none-" });
      assert.deepEqual(yield* discoverKiroSkills({ cwd: empty, home: empty }), []);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("parseKiroSkillMetadata", () => {
  it("reads block descriptions and falls back to the folder name", () => {
    assert.deepEqual(
      parseKiroSkillMetadata("---\nname: x\ndescription: >-\n  one\n  two\n---\n", "folder"),
      { name: "x", description: "one two" },
    );
    assert.deepEqual(parseKiroSkillMetadata("# No frontmatter\n", "folder"), { name: "folder" });
  });

  it("skips a skill whose frontmatter is not valid YAML", () => {
    assert.strictEqual(parseKiroSkillMetadata("---\nname: [unclosed\n---\n", "folder"), undefined);
  });
});
