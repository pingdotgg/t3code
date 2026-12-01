import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { findClaudeUnapprovedExternalImports } from "./ClaudeExternalImports.ts";

const setup = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.realPath(
    yield* fileSystem.makeTempDirectoryScoped({ prefix: "claude-external-imports-" }),
  );
  const top = path.join(root, "top");
  const cwd = path.join(top, "middle", "bottom");
  yield* fileSystem.makeDirectory(path.join(cwd, ".git"), { recursive: true });
  yield* fileSystem.writeFileString(path.join(top, "AGENTS.md"), "codeword\n");
  const accountConfigPath = path.join(root, ".claude.json");
  const find = findClaudeUnapprovedExternalImports({
    cwd,
    claudeHome: path.join(root, ".claude"),
    accountConfigPath,
    homeDirectory: root,
  });
  return { fileSystem, path, top, cwd, accountConfigPath, find };
});

describe("findClaudeUnapprovedExternalImports", () => {
  it.effect("finds an ancestor CLAUDE.md import outside the project until it is answered", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { fileSystem, path, top, cwd, accountConfigPath, find } = yield* setup;
        const claudeMd = path.join(top, "CLAUDE.md");
        yield* fileSystem.writeFileString(claudeMd, "@AGENTS.md\n");

        assert.deepStrictEqual(yield* find, [
          { path: path.join(top, "AGENTS.md"), importedBy: claudeMd },
        ]);

        yield* fileSystem.writeFileString(
          accountConfigPath,
          JSON.stringify({ projects: { [cwd]: { hasClaudeMdExternalIncludesApproved: true } } }),
        );
        assert.deepStrictEqual(yield* find, []);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("follows imports inside the project and ignores code and missing files", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { fileSystem, path, top, cwd, find } = yield* setup;
        yield* fileSystem.writeFileString(
          path.join(cwd, "CLAUDE.md"),
          "See `@../../AGENTS.md` and @./missing.md\n```\n@../../AGENTS.md\n```\n@docs/rules.md\n",
        );
        yield* fileSystem.makeDirectory(path.join(cwd, "docs"));
        const rules = path.join(cwd, "docs", "rules.md");
        yield* fileSystem.writeFileString(rules, "@~/top/AGENTS.md\n");

        assert.deepStrictEqual(yield* find, [
          { path: path.join(top, "AGENTS.md"), importedBy: rules },
        ]);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );
});
