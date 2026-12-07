import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import {
  claudeCodeInstructionSources,
  codexInstructionSources,
} from "@t3tools/provider-core/server/userInstructions";
import { claudeMemoryImports, loadUserInstructionFiles } from "./UserInstructionFiles.ts";

describe("user instruction files", () => {
  it.effect("skips files Claude Code imports from its memory file and reports missing ones", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const home = yield* fileSystem.makeTempDirectoryScoped();
      yield* fileSystem.makeDirectory(`${home}/.claude`);
      yield* fileSystem.makeDirectory(`${home}/rules`);
      yield* fileSystem.makeDirectory(`${home}/project`);
      yield* fileSystem.writeFileString(`${home}/rules/general.md`, "General rule.");
      yield* fileSystem.writeFileString(`${home}/rules/personal.md`, "Personal rule.");
      yield* fileSystem.writeFileString(`${home}/rules/extra.md`, "Extra rule.");
      yield* fileSystem.writeFileString(
        `${home}/.claude/CLAUDE.md`,
        "# Host\n\n@~/rules/general.md\n@../rules/personal.md\n\n```\n@~/rules/extra.md\n```\n",
      );
      const paths = [
        "~/rules/general.md",
        `${home}/rules/personal.md`,
        `${home}/rules/extra.md`,
        `${home}/rules/missing.md`,
        "relative.md",
      ];

      const claude = yield* loadUserInstructionFiles(
        paths,
        { cwd: `${home}/project`, ...claudeCodeInstructionSources("~/.claude") },
        home,
      );
      assert.deepStrictEqual(
        claude.files.map((file) => file.text),
        ["Extra rule."],
      );
      assert.deepStrictEqual(claude.loadedNatively, [
        "~/rules/general.md",
        `${home}/rules/personal.md`,
      ]);
      assert.deepStrictEqual(claude.problems, [
        { path: `${home}/rules/missing.md`, reason: "not found" },
        { path: "relative.md", reason: "not an absolute path" },
      ]);

      // Codex does not follow imports, so it gets every readable file.
      const codex = yield* loadUserInstructionFiles(
        paths,
        { cwd: `${home}/project`, ...codexInstructionSources(`${home}/.codex`) },
        home,
      );
      assert.deepStrictEqual(
        codex.files.map((file) => file.text),
        ["General rule.", "Personal rule.", "Extra rule."],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("counts only the file a provider picks among alternatives", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const home = yield* fileSystem.makeTempDirectoryScoped();
      yield* fileSystem.makeDirectory(`${home}/.codex`);
      yield* fileSystem.writeFileString(`${home}/.codex/AGENTS.override.md`, "Override.");
      yield* fileSystem.writeFileString(`${home}/.codex/AGENTS.md`, "Shadowed.");
      const loaded = yield* loadUserInstructionFiles(
        [`${home}/.codex/AGENTS.md`, `${home}/.codex/AGENTS.override.md`],
        { cwd: null, ...codexInstructionSources(`${home}/.codex`) },
        home,
      );
      assert.deepStrictEqual(
        loaded.files.map((file) => file.text),
        ["Shadowed."],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("counts unconditional Claude rules and resolves imports from a symlink's folder", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const home = yield* fileSystem.makeTempDirectoryScoped();
      yield* fileSystem.makeDirectory(`${home}/.claude/rules/nested`, { recursive: true });
      yield* fileSystem.makeDirectory(`${home}/store`);
      yield* fileSystem.writeFileString(`${home}/always.md`, "Always.");
      yield* fileSystem.writeFileString(`${home}/scoped.md`, "Scoped.");
      yield* fileSystem.writeFileString(`${home}/.claude/imported.md`, "Imported.");
      yield* fileSystem.writeFileString(`${home}/store/imported.md`, "Wrong folder.");
      yield* fileSystem.writeFileString(
        `${home}/.claude/rules/nested/always.md`,
        "@../../../always.md",
      );
      yield* fileSystem.writeFileString(
        `${home}/.claude/rules/scoped.md`,
        "---\npaths:\n  - src/**\n---\n@../../scoped.md",
      );
      // The memory file is a symlink into another folder, as with home-manager.
      yield* fileSystem.writeFileString(`${home}/store/CLAUDE.md`, "@imported.md");
      yield* fileSystem.symlink(`${home}/store/CLAUDE.md`, `${home}/.claude/CLAUDE.md`);
      const loaded = yield* loadUserInstructionFiles(
        [
          `${home}/always.md`,
          `${home}/scoped.md`,
          `${home}/.claude/imported.md`,
          `${home}/store/imported.md`,
        ],
        { cwd: null, ...claudeCodeInstructionSources(`${home}/.claude`) },
        home,
      );
      assert.deepStrictEqual(
        loaded.files.map((file) => file.text),
        ["Scoped.", "Wrong folder."],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("reports every file when the session cannot take them", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const home = yield* fileSystem.makeTempDirectoryScoped();
      yield* fileSystem.writeFileString(`${home}/rule.md`, "Rule.");
      const loaded = yield* loadUserInstructionFiles(
        [`${home}/rule.md`],
        { cwd: null, globalFiles: [], projectFileNames: [], deliveryBlocked: "blocked" },
        home,
      );
      assert.deepStrictEqual(loaded.files, []);
      assert.deepStrictEqual(loaded.problems, [{ path: `${home}/rule.md`, reason: "blocked" }]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it("reads imports outside code", () => {
    assert.deepStrictEqual(
      claudeMemoryImports("See @a.md and `@b.md`.\n```\n@c.md\n```\nmail me@d.md\n@~/e.md"),
      ["a.md", "~/e.md"],
    );
  });
});
