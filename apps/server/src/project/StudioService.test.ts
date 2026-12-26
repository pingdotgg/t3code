import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { CommandId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as ProjectEnrichmentService from "./ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "./ProjectFaviconResolver.ts";
import * as ProjectService from "./ProjectService.ts";
import * as RepositoryIdentityResolver from "./RepositoryIdentityResolver.ts";
import * as StudioService from "./StudioService.ts";

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for studio creation"),
} as ProviderAdapter.ProviderAdapter["Service"];

const layerEnrichment = ProjectEnrichmentService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
        resolve: () => Effect.succeed(null),
      }),
      Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
        invalidate: () => Effect.void,
        resolvePath: () => Effect.succeed(null),
      }),
    ),
  ),
);

describe("StudioService", () => {
  it.effect(
    "creates a managed Studio folder, INSTRUCTIONS.md, backing project, and main chat thread",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cue-studio-test-" });
        const repoDir = path.join(baseDir, "existing-repo");
        yield* fileSystem.makeDirectory(repoDir, { recursive: true });

        const databaseLayer = SqlitePersistence.layerMemory;
        const orchestratorLayer = ProviderReplayHarness.layerWithRegistry(
          { name: "studio-service" },
          ProviderAdapterRegistry.layerFromAdapters([adapter]),
          { databaseLayer, runEffectWorker: false },
        );
        const testLayer = StudioService.layer.pipe(
          Layer.provideMerge(orchestratorLayer),
          Layer.provideMerge(RuntimeLayer.layerProjectService),
          Layer.provideMerge(layerEnrichment),
          Layer.provideMerge(WorkspacePaths.layer),
          Layer.provideMerge(databaseLayer),
          Layer.provideMerge(ServerSettings.layerTest()),
          Layer.provideMerge(ServerConfig.layerTest(baseDir, baseDir)),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );

        yield* Effect.gen(function* () {
          const projects = yield* ProjectService.ProjectService;
          const studios = yield* StudioService.StudioService;
          const orchestrator = yield* Orchestrator.OrchestratorV2;

          const linkedRepo = yield* projects.create({
            commandId: CommandId.make("seed-repo"),
            projectId: ProjectId.make("repo-1"),
            title: "Frankie iOS",
            workspaceRoot: repoDir,
          });

          const created = yield* studios.createStudio({
            name: "Frankie v2 Launch",
            modelSelection: {
              instanceId,
              model: "gpt-5.4",
            },
            instructions: "Keep copy concise.",
            linkedProjectIds: [linkedRepo.id],
          });

          assert.strictEqual(
            path.dirname(created.workspaceRoot),
            StudioService.studioFolderRoot(baseDir, path),
          );
          assert.isTrue(
            yield* fileSystem.exists(
              path.join(created.workspaceRoot, StudioService.STUDIO_FILES_DIR),
            ),
          );
          assert.isTrue(
            yield* fileSystem.exists(
              path.join(created.workspaceRoot, StudioService.STUDIO_MEMORY_DIR),
            ),
          );
          yield* fileSystem.writeFileString(
            path.join(created.workspaceRoot, StudioService.STUDIO_MEMORY_DIR, "decisions.md"),
            "Ship v2 in June.\n",
          );
          yield* fileSystem.writeFileString(
            path.join(created.workspaceRoot, StudioService.STUDIO_FILES_DIR, "launch-plan.md"),
            "# Launch Plan\n",
          );
          const readManifest = yield* StudioService.readStudioTurnContextFiles(
            fileSystem,
            path,
            created.workspaceRoot,
          );
          assert.strictEqual(readManifest.instructions, "Keep copy concise.\n");
          assert.deepStrictEqual(readManifest.memoryFiles, [
            { name: "decisions.md", content: "Ship v2 in June." },
          ]);
          assert.deepStrictEqual(readManifest.contextFiles, ["launch-plan.md"]);
          const savedInstructions = yield* fileSystem.readFileString(
            path.join(created.workspaceRoot, StudioService.STUDIO_INSTRUCTIONS_FILE),
          );
          assert.strictEqual(savedInstructions, "Keep copy concise.\n");

          const stored = yield* projects.getById(created.projectId);
          assert.isTrue(Option.isSome(stored));
          if (Option.isSome(stored)) {
            assert.strictEqual(stored.value.studioMainThreadId, created.mainThreadId);
            assert.deepStrictEqual(stored.value.linkedProjectIds, [linkedRepo.id]);
          }

          const mainThread = yield* orchestrator.getThreadShell(created.mainThreadId);
          assert.isNotNull(mainThread);
          if (mainThread !== null) {
            assert.strictEqual(mainThread.projectId, created.projectId);
            assert.strictEqual(mainThread.title, "Frankie v2 Launch");
          }

          const duplicate = yield* studios.createStudio({
            name: "Frankie v2 Launch",
            modelSelection: {
              instanceId,
              model: "gpt-5.4",
            },
          });
          assert.notStrictEqual(duplicate.workspaceRoot, created.workspaceRoot);

          const converted = yield* studios.convertProjectToStudio({
            projectId: linkedRepo.id,
            modelSelection: {
              instanceId,
              model: "gpt-5.4",
            },
          });
          assert.strictEqual(converted.projectId, linkedRepo.id);
          assert.strictEqual(converted.workspaceRoot, repoDir);
          assert.isFalse(
            yield* fileSystem.exists(path.join(repoDir, StudioService.STUDIO_FILES_DIR)),
          );
          const convertedProject = yield* projects.getById(linkedRepo.id);
          assert.isTrue(Option.isSome(convertedProject));
          if (Option.isSome(convertedProject)) {
            assert.strictEqual(convertedProject.value.studioMainThreadId, converted.mainThreadId);
          }

          const convertedAgain = yield* studios.convertProjectToStudio({
            projectId: linkedRepo.id,
            modelSelection: {
              instanceId,
              model: "gpt-5.4",
            },
          });
          assert.strictEqual(convertedAgain.mainThreadId, converted.mainThreadId);
        }).pipe(Effect.provide(testLayer));
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it("formats main chat and child thread instructions with Studio manifest", () => {
    const main = StudioService.buildStudioTurnInstructions({
      studioTitle: "Spring Offsite",
      studioWorkspaceRoot: "/studios/spring-offsite",
      isMainChat: true,
      instructions: "Keep budget under $15k.",
      memoryFiles: [{ name: "preferences.md", content: "Prefer Melbourne venues." }],
      linkedProjects: [
        {
          id: ProjectId.make("repo-app"),
          title: "Offsite Site",
          workspaceRoot: "/code/offsite-site",
        },
      ],
      trackedFolders: [{ name: "assets", path: "/Users/luke/assets" }],
      contextFiles: ["venues.md"],
      threads: [
        {
          id: ThreadId.make("thread-1"),
          title: "Compare hotels",
          status: "active",
          projectTitle: "Offsite Site",
        },
      ],
    });
    assert.include(main, "main coordinator chat");
    assert.include(main, "delegate_task");
    assert.include(main, "Keep budget under $15k.");
    assert.include(main, "#### preferences.md");
    assert.include(main, "Prefer Melbourne venues.");
    assert.include(main, "projectId: `repo-app`");
    assert.include(main, "/Users/luke/assets");
    assert.include(main, "`files/venues.md`");
    assert.include(main, "[active] Compare hotels");

    const child = StudioService.buildStudioTurnInstructions({
      studioTitle: "Spring Offsite",
      studioWorkspaceRoot: "/studios/spring-offsite",
      isMainChat: false,
      instructions: "Keep budget under $15k.",
      memoryFiles: [{ name: "preferences.md", content: "Prefer Melbourne venues." }],
      threads: [
        {
          id: ThreadId.make("thread-1"),
          title: "Compare hotels",
          status: "active",
        },
      ],
    });
    assert.notInclude(child, "main coordinator chat");
    assert.include(child, 'belongs to the Studio "Spring Offsite"');
    assert.include(child, "Keep budget under $15k.");
    assert.include(child, "Prefer Melbourne venues.");
    assert.notInclude(child, "### Studio threads");
  });
});
