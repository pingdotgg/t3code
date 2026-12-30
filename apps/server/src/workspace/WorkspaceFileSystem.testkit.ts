import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ServerConfig from "../config.ts";
import * as KnownWorkspaces from "./KnownWorkspaces.ts";
import * as WorkspaceEntries from "./WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "./WorkspaceFileSystem.ts";
import * as WorkspacePaths from "./WorkspacePaths.ts";

export const UNKNOWN_WORKSPACE_PREFIX = "t3code-unknown-workspace-";
export const layerKnownWorkspacesTest = Layer.succeed(
  KnownWorkspaces.KnownWorkspaces,
  KnownWorkspaces.KnownWorkspaces.of({
    contains: (realPath) => Effect.succeed(!realPath.includes(UNKNOWN_WORKSPACE_PREFIX)),
    assertContains: (cwd) =>
      cwd.includes(UNKNOWN_WORKSPACE_PREFIX)
        ? Effect.fail(new KnownWorkspaces.UnknownWorkspaceError({ cwd }))
        : Effect.void,
  }),
);

export const layerTest = WorkspaceFileSystem.layer.pipe(
  Layer.provide(layerKnownWorkspacesTest),
  Layer.provideMerge(WorkspaceEntries.layer),
  Layer.provideMerge(WorkspacePaths.layer),
  Layer.provideMerge(
    ServerConfig.ServerConfig.layerTest(process.cwd(), {
      prefix: "t3-workspace-files-test-",
    }),
  ),
  Layer.provideMerge(NodeServices.layer),
);
