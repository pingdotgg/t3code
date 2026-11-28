import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as KnownWorkspaces from "./KnownWorkspaces.ts";

it.effect("containsPath admits a removed managed worktree but no foreign folder or root", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-known-base-" });
    const projectRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-known-project-" });
    const outside = yield* fs.makeTempDirectoryScoped({ prefix: "t3-known-outside-" });

    const layer = KnownWorkspaces.layer.pipe(
      Layer.provideMerge(ServerConfig.layerTest(projectRoot, baseDir)),
      Layer.provide(
        Layer.mock(ProjectStore.ProjectStoreV2)({
          listShells: () =>
            Effect.succeed([
              {
                id: ProjectId.make("project"),
                title: "Project",
                workspaceRoot: projectRoot,
                defaultModelSelection: null,
                scripts: [],
                createdAt: "2026-01-01T00:00:00.000Z",
                updatedAt: "2026-01-01T00:00:00.000Z",
              },
            ]),
        }),
      ),
      Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
      Layer.provide(
        ServerSettings.ServerSettingsService.layerTest({
          worktreesDirectory: "",
          previousWorktreesDirectories: [],
        }),
      ),
      Layer.provide(SqlitePersistence.layerMemory),
      Layer.provideMerge(NodeServices.layer),
    );

    yield* Effect.gen(function* () {
      const { worktreesDir } = yield* ServerConfig.ServerConfig;
      const known = yield* KnownWorkspaces.KnownWorkspaces;
      assert.isTrue(yield* known.containsPath(projectRoot));
      // Temp dirs sit under a symlink on macOS, so the lexical path alone would miss the root.
      assert.isTrue(yield* known.containsPath(path.join(worktreesDir, "project", "t3-removed")));
      assert.isFalse(yield* known.containsPath(outside));
      assert.isFalse(yield* known.containsPath(path.join(outside, "missing")));
      assert.isFalse(yield* known.containsPath("/"));
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(NodeServices.layer)),
);
