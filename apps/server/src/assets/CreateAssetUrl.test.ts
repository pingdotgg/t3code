import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId, ThreadId } from "@t3tools/contracts";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as AssetSigner from "./AssetSigner.ts";
import * as NativeAppIconResolver from "./NativeAppIconResolver.ts";
import * as WorkspacePreviewRevisions from "./WorkspacePreviewRevisions.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import * as BuiltInDrivers from "../sourceControl/builtInDrivers.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { ASSET_ROUTE_PREFIX, resolveAsset } from "./AssetAccess.ts";
import { issueAssetCreateUrl } from "./CreateAssetUrl.ts";

const layerConfig = ServerConfig.ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-create-asset-url-test-",
});

const layerAssetServices = Layer.mergeAll(
  TestClock.layer(),
  NodeHttpPlatform.layer,
  layerConfig,
  WorkspacePaths.layer,
  ProjectFaviconResolver.layer.pipe(
    Layer.provide(WorkspacePaths.layer),
    Layer.provide(T3ProjectFileLoader.layer),
  ),
  NativeAppIconResolver.layer.pipe(Layer.provide(layerConfig)),
  AssetSigner.layer.pipe(
    Layer.provideMerge(ServerSecretStore.layer.pipe(Layer.provide(layerConfig))),
  ),
  WorkspacePreviewRevisions.layer,
  Layer.succeed(
    Orchestrator.OrchestratorV2,
    {} as unknown as Orchestrator.OrchestratorV2["Service"],
  ),
  Layer.succeed(
    ProjectStore.ProjectStoreV2,
    {} as unknown as ProjectStore.ProjectStoreV2["Service"],
  ),
  Layer.succeed(
    ProjectCloneTracker.ProjectCloneTracker,
    {} as unknown as ProjectCloneTracker.ProjectCloneTracker["Service"],
  ),
  Layer.succeed(BuiltInDrivers.SourceControlDrivers, BuiltInDrivers.fromInstances([])),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const layerThreadsAndProjects = (input: {
  readonly threadWorkspaceRoot: string | null;
  readonly projectWorkspaceRoot: string | null;
}) =>
  Layer.mergeAll(
    Layer.succeed(ThreadManagement.ThreadManagementService, {
      getThreadRecords: () =>
        Effect.succeed({
          thread: {
            id: ThreadId.make("thread:aliased"),
            projectId: ProjectId.make("project:aliased"),
            worktreePath: input.threadWorkspaceRoot,
          },
        } as never),
    } as unknown as ThreadManagement.ThreadManagementService["Service"]),
    Layer.succeed(ProjectService.ProjectService, {
      getById: () =>
        Effect.succeed(
          input.projectWorkspaceRoot === null
            ? Option.none()
            : Option.some({ workspaceRoot: input.projectWorkspaceRoot } as never),
        ),
    } as unknown as ProjectService.ProjectService["Service"]),
  );

const makeAliasedProject = Effect.fn(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fileSystem.realPath(
    yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-asset-create-url-" }),
  );
  const realProjects = path.join(directory, "Documents", "git-repos");
  yield* fileSystem.makeDirectory(path.join(realProjects, "proj", "sub"), { recursive: true });
  yield* fileSystem.writeFileString(
    path.join(realProjects, "proj", "sub", "index.html"),
    '<link rel="stylesheet" href="style.css">',
  );
  yield* fileSystem.writeFileString(
    path.join(realProjects, "proj", "sub", "style.css"),
    "body { color: red; }",
  );
  yield* fileSystem.symlink(realProjects, path.join(directory, "git-repos"));
  return {
    workspaceRoot: path.join(directory, "git-repos", "proj"),
    aliasedPage: path.join(directory, "git-repos", "proj", "sub", "index.html"),
    page: path.join(realProjects, "proj", "sub", "index.html"),
    styleSheet: path.join(realProjects, "proj", "sub", "style.css"),
  };
});

const createToken = (input: {
  readonly page: string;
  readonly threadWorkspaceRoot: string | null;
  readonly projectWorkspaceRoot: string | null;
}) =>
  Effect.gen(function* () {
    const result = yield* issueAssetCreateUrl({
      resource: {
        _tag: "media-file",
        threadId: ThreadId.make("thread:aliased"),
        path: input.page,
      },
    });
    const suffix = result.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
    return suffix.slice(0, suffix.indexOf("/"));
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        layerAssetServices,
        layerThreadsAndProjects({
          threadWorkspaceRoot: input.threadWorkspaceRoot,
          projectWorkspaceRoot: input.projectWorkspaceRoot,
        }),
      ),
    ),
  );

describe.skipIf(!symlinksSupported)("a thread's HTML page linked by its real path", () => {
  it.effect("loads its stylesheet from the thread's project opened through a symlink", () =>
    Effect.gen(function* () {
      const project = yield* makeAliasedProject();
      const token = yield* createToken({
        page: project.page,
        threadWorkspaceRoot: null,
        projectWorkspaceRoot: project.workspaceRoot,
      });

      expect(yield* resolveAsset(token, "style.css")).toEqual({
        kind: "file",
        path: project.styleSheet,
        renderIntent: "file-preview",
      });
    }).pipe(Effect.provide(layerAssetServices)),
  );

  // The link is spelled with the project's alias, as the client sends the path the agent
  // wrote, while the file it serves sits at the same place through the alias.
  it.effect("loads its stylesheet when the link is spelled with the project's alias", () =>
    Effect.gen(function* () {
      const project = yield* makeAliasedProject();
      const token = yield* createToken({
        page: project.aliasedPage,
        threadWorkspaceRoot: null,
        projectWorkspaceRoot: project.workspaceRoot,
      });

      expect(yield* resolveAsset(token, "style.css")).toEqual({
        kind: "file",
        path: project.styleSheet,
        renderIntent: "file-preview",
      });
    }).pipe(Effect.provide(layerAssetServices)),
  );

  it.effect("loads its stylesheet when the project's alias is only on the root", () =>
    Effect.gen(function* () {
      const project = yield* makeAliasedProject();
      const token = yield* createToken({
        page: project.page,
        threadWorkspaceRoot: project.workspaceRoot,
        projectWorkspaceRoot: project.workspaceRoot,
      });

      expect(yield* resolveAsset(token, "style.css")).toEqual({
        kind: "file",
        path: project.styleSheet,
        renderIntent: "file-preview",
      });
    }).pipe(Effect.provide(layerAssetServices)),
  );

  it.effect("leaves a PDF bound to the file it was issued for", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const project = yield* makeAliasedProject();
      const pdf = path.join(path.dirname(project.page), "report.pdf");
      yield* fileSystem.writeFileString(pdf, "%PDF-1.4 original");
      const token = yield* createToken({
        page: pdf,
        threadWorkspaceRoot: null,
        projectWorkspaceRoot: project.workspaceRoot,
      });

      expect(yield* resolveAsset(token, "report.pdf")).toMatchObject({ kind: "file" });
      expect(yield* resolveAsset(token, "style.css")).toBeNull();

      const replacement = path.join(path.dirname(project.page), "replacement.pdf");
      yield* fileSystem.writeFileString(replacement, "%PDF-1.4 replacement");
      yield* fileSystem.rename(replacement, pdf);
      expect(yield* resolveAsset(token, "report.pdf")).toBeNull();
    }).pipe(Effect.provide(layerAssetServices)),
  );

  it.effect("is served alone when the thread's project is gone", () =>
    Effect.gen(function* () {
      const project = yield* makeAliasedProject();
      const token = yield* createToken({
        page: project.page,
        threadWorkspaceRoot: null,
        projectWorkspaceRoot: null,
      });

      expect(yield* resolveAsset(token, "index.html")).toMatchObject({ kind: "file" });
      expect(yield* resolveAsset(token, "style.css")).toBeNull();
    }).pipe(Effect.provide(layerAssetServices)),
  );
});
