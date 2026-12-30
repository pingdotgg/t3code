// oxlint-disable effecttsgo/node-builtin-import -- a directory junction needs no privilege on Windows.
import { type BotAsker } from "@t3tools/contracts/bots";
import { type Project as ProjectRecord } from "@t3tools/contracts/project";
import * as NodeFSP from "node:fs/promises";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  BotId,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ServerProvider } from "@t3tools/contracts/server";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as BotThreads from "../../../bots/BotThreads.ts";
import * as ServerConfig from "../../../config.ts";
import { ClaudeProviderCapabilities } from "../../../orchestration-v2/Adapters/ClaudeAdapter.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecoveryService from "../../../orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as ThreadImportService from "../../../orchestration-v2/ThreadImportService.ts";
import * as ThreadLaunch from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as HandoffImport from "../../../peer/handoff/HandoffImport.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as ProjectCloneTracker from "../../../project/ProjectCloneTracker.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as DocumentText from "../../../provider/DocumentText.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ProviderRegistryMock from "../../../provider/testUtils/providerRegistryMock.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as SourceControlRepositoryService from "../../../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as LaunchNotices from "../../LaunchNotices.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { idleThreadProjection, liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as ProjectHandlers from "./handlers.ts";
import { ProjectToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment");

const clientLaunchHarness = (input: {
  readonly runtimeModeCeiling: RuntimeMode;
  readonly pullRequests?: boolean;
  readonly linked?: boolean;
  readonly defaultRuntimeMode?: RuntimeMode;
  readonly defaultThreadEnvMode?: "local" | "worktree";
  readonly fallbackModel?: ModelSelection;
  readonly providers?: readonly ServerProvider[];
  /** Where Settings saves a project's model; the legacy project field stays null. */
  readonly overrideModel?: ModelSelection;
  readonly overrideThreadEnvMode?: "local" | "worktree";
  /** The environment's default model, for a project without its own, turned off in the model list. */
  readonly hiddenEnvironmentModel?: ModelSelection;
  readonly defaultAutoPull?: boolean;
  readonly launched: Array<ThreadLaunch.ThreadLaunchInput>;
  readonly workspaceRoot?: string;
  readonly checkWorktreeBase?: ThreadLaunch.ThreadLaunchService["Service"]["checkWorktreeBase"];
  readonly hostedAppUrl?: string;
  /** The orchestrator refuses the new thread's mode, as under a managed ceiling. */
  readonly refusedByCeiling?: true;
  /** A thread making the call, instead of a client. */
  readonly callerThread?: OrchestrationV2ThreadShell;
  readonly isScratchProject?: (projectId: ProjectId) => boolean;
  readonly onDeleteProject?: (projectId: ProjectId) => void;
  readonly importThread?: ThreadImportService.ThreadImportService["Service"]["importThread"];
}) => {
  const projectId = ProjectId.make("project:client-target");
  const modelSelection = {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "claude-opus",
  };
  const projectDefaultModel =
    input.overrideModel === undefined && input.hiddenEnvironmentModel === undefined
      ? modelSelection
      : null;
  const workspaceRoot = input.workspaceRoot ?? "/projects/client-target";

  const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-client-launch-",
    name: "mcp-project-handlers",
    environmentDescriptor: {
      environmentId,
      label: "Test",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.0",
      capabilities: { repositoryIdentity: false },
    },
    settings: {
      fallbackModelSelection: input.fallbackModel ?? null,
      ...(input.hiddenEnvironmentModel === undefined
        ? {}
        : {
            defaultModelSelection: input.hiddenEnvironmentModel,
            providerModelPreferences: {
              [input.hiddenEnvironmentModel.instanceId]: {
                hiddenModels: [input.hiddenEnvironmentModel.model],
                modelOrder: [],
              },
            },
          }),
      ...(input.defaultAutoPull === undefined ? {} : { defaultAutoPull: input.defaultAutoPull }),
      ...(input.defaultRuntimeMode === undefined
        ? {}
        : { defaultRuntimeMode: input.defaultRuntimeMode }),
      ...(input.defaultThreadEnvMode === undefined
        ? {}
        : { defaultThreadEnvMode: input.defaultThreadEnvMode }),
      ...(input.overrideModel === undefined && input.overrideThreadEnvMode === undefined
        ? {}
        : {
            projectSettingsFolded: true,
            projectSettingsOverrides: {
              [projectId]: {
                ...(input.overrideModel === undefined
                  ? {}
                  : { defaultModelSelection: input.overrideModel }),
                ...(input.overrideThreadEnvMode === undefined
                  ? {}
                  : { defaultThreadEnvMode: input.overrideThreadEnvMode }),
              },
            },
          }),
    },
  });
  const layerSeed = Layer.effectDiscard(
    Effect.gen(function* () {
      const projectStore = yield* ProjectStore.ProjectStoreV2;
      yield* projectStore.apply({
        sequence: 1,
        eventId: EventId.make("seed:project:client-target"),
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: "2026-01-01T00:00:00.000Z",
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId,
          title: "client-target",
          workspaceRoot,
          defaultModelSelection: projectDefaultModel,
          scripts: [],
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      });
    }),
  );
  const layerSupport = layerSeed.pipe(Layer.provideMerge(layerBase));

  const layerWrappedThreads = Layer.effect(
    ThreadManagement.ThreadManagementService,
    Effect.map(ThreadManagement.ThreadManagementService, (real) =>
      ThreadManagement.ThreadManagementService.of({
        ...real,
        // A thread exists once a launch started it.
        getThreadShell: (threadId) => {
          if (threadId === input.callerThread?.id) return Effect.succeed(input.callerThread);
          const launch = input.launched.find((candidate) => candidate.threadId === threadId);
          return Effect.succeed(
            launch === undefined
              ? null
              : {
                  ...liveThreadShell(launch.threadId!),
                  projectId: launch.projectId,
                  modelSelection: launch.modelSelection ?? modelSelection,
                  deletedAt: null,
                },
          );
        },
      }),
    ),
  ).pipe(Layer.provide(layerSupport));

  const layerWrappedLaunch = Layer.effect(
    ThreadLaunch.ThreadLaunchService,
    Effect.map(ThreadLaunch.ThreadLaunchService, (real) =>
      ThreadLaunch.ThreadLaunchService.of({
        ...real,
        checkWorktreeBase: input.checkWorktreeBase ?? (() => Effect.void),
        launch: (launch) => {
          input.launched.push(launch);
          if (input.refusedByCeiling) {
            return Effect.fail(
              new ThreadLaunch.ThreadLaunchError({
                operation: "create-thread",
                commandId: launch.commandId,
                projectId: launch.projectId,
                cause: new Orchestrator.OrchestratorRuntimeModeAboveCeilingError({
                  commandId: launch.commandId,
                  threadId: launch.threadId ?? ThreadId.make("thread:refused"),
                  refused: "mode",
                  runtimeMode: launch.runtimeMode,
                  maxRuntimeMode: "approval-required",
                  organization: "Example Corp",
                }),
              }),
            );
          }
          const launchedThreadId = launch.threadId ?? ThreadId.make("thread:launched");
          return Effect.succeed({
            threadId: launchedThreadId,
            projection: {
              ...idleThreadProjection({
                ...liveThreadShell(launchedThreadId, {
                  runtimeMode: launch.runtimeMode,
                  interactionMode: launch.interactionMode,
                }),
                projectId: launch.projectId,
                title: launch.title,
                modelSelection: launch.modelSelection ?? modelSelection,
              }),
              runs:
                launch.initialMessage === undefined
                  ? []
                  : [
                      {
                        id: RunId.make(`run:${launchedThreadId}`),
                        threadId: launchedThreadId,
                        ordinal: 1,
                        providerInstanceId: modelSelection.instanceId,
                        modelSelection: launch.modelSelection ?? modelSelection,
                        providerThreadId: null,
                        userMessageId: launch.initialMessage.messageId!,
                        rootNodeId: null,
                        activeAttemptId: null,
                        status: "starting",
                        requestedAt: DateTime.makeUnsafe(0),
                        startedAt: null,
                        completedAt: null,
                        checkpointId: null,
                        contextHandoffId: null,
                      },
                    ],
            },
            resumed: false,
          });
        },
      }),
    ),
  ).pipe(Layer.provide(layerSupport));

  const layerWrappedProjects = Layer.effect(
    Project.ProjectService,
    Effect.map(Project.ProjectService, (real) =>
      Project.ProjectService.of({
        ...real,
        workspaceScanDirectory: Effect.succeed,
        ...(input.onDeleteProject === undefined
          ? {}
          : {
              delete: (deleteInput) =>
                Effect.sync(() => {
                  input.onDeleteProject!(deleteInput.projectId);
                }).pipe(Effect.andThen(real.delete(deleteInput))),
            }),
      }),
    ),
  ).pipe(Layer.provide(layerSupport));

  const layerWrappedManagedFolders = Layer.effect(
    ManagedProjectFolders.ManagedProjectFolders,
    Effect.map(ManagedProjectFolders.ManagedProjectFolders, (real) =>
      ManagedProjectFolders.ManagedProjectFolders.of({
        ...real,
        namedProjectsRoot: "/projects",
        isScratchProject: (id) => Effect.succeed(input.isScratchProject?.(id) ?? false),
      }),
    ),
  ).pipe(Layer.provide(layerSupport));

  const layerWrappedImport =
    input.importThread === undefined
      ? Layer.empty
      : Layer.effect(
          ThreadImportService.ThreadImportService,
          Effect.map(ThreadImportService.ThreadImportService, (real) =>
            ThreadImportService.ThreadImportService.of({
              ...real,
              importThread: input.importThread!,
            }),
          ),
        ).pipe(Layer.provide(layerSupport));

  const layerDependencies = Layer.mergeAll(
    layerSupport,
    ProviderRegistryMock.layer(input.providers ?? []),
    layerWrappedThreads,
    layerWrappedLaunch,
    layerWrappedProjects,
    layerWrappedManagedFolders,
    layerWrappedImport,
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId,
      requestNamespace: "client:session-1",
      thread:
        input.callerThread === undefined
          ? undefined
          : {
              threadId: input.callerThread.id,
              providerSessionId: "provider-session-caller",
              providerInstanceId: input.callerThread.modelSelection.instanceId,
            },
      client:
        input.callerThread === undefined
          ? {
              sessionId: "session-1",
              label: "Claude Code",
              access: input.runtimeModeCeiling,
              ...(input.linked ? { linked: true } : {}),
              hostedAppUrl: input.hostedAppUrl,
            }
          : undefined,
      issuedAt: 0,
      capabilities: new Set([
        "orchestration" as const,
        ...(input.pullRequests ? ["pull-requests" as const] : []),
      ]),
    }),
    DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer)),
  );

  return Effect.gen(function* () {
    const built = yield* Layer.build(
      McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
        Layer.provideMerge(layerDependencies),
      ),
    );
    const toolkit = yield* ProjectToolkit.pipe(Effect.provideContext(built));
    const call = <Name extends keyof typeof ProjectToolkit.tools>(
      name: Name,
      params: Parameters<typeof toolkit.handle<Name>>[1],
    ) =>
      toolkit
        .handle(name, params)
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provideContext(built));
    return { projectId, modelSelection, built, call };
  });
};

it.effect(
  "a client launches with the project's default model and mode, capped at its ceiling",
  () =>
    Effect.gen(function* () {
      const launchWith = Effect.fn("test.launchWith")(function* (
        runtimeModeCeiling: RuntimeMode,
        defaultRuntimeMode: RuntimeMode,
        params: {
          readonly title: string;
          readonly generateTitle?: boolean;
          readonly message?: string;
          readonly outputSchema?: { readonly type: "object" };
          readonly runtimeMode?: RuntimeMode;
          readonly targeted?: false;
          readonly overrideModel?: ModelSelection;
          readonly hostedAppUrl?: string;
          readonly refusedByCeiling?: true;
        },
      ) {
        const { targeted, overrideModel, hostedAppUrl, refusedByCeiling, ...input } = params;
        const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
        return yield* Effect.scoped(
          Effect.gen(function* () {
            const { projectId, modelSelection, call } = yield* clientLaunchHarness({
              runtimeModeCeiling,
              defaultRuntimeMode,
              launched,
              ...(overrideModel === undefined ? {} : { overrideModel }),
              ...(hostedAppUrl === undefined ? {} : { hostedAppUrl }),
              ...(refusedByCeiling === undefined ? {} : { refusedByCeiling }),
            });
            const result = yield* call(
              "t3_thread_launch",
              targeted === false ? input : { ...input, projectId },
            );
            return { result: result.at(-1)?.result, launched, projectId, modelSelection };
          }),
        );
      });

      const belowCeiling = yield* launchWith("full-access", "approval-required", {
        title: "Fix",
        message: "Fix the bug",
      });
      expect(belowCeiling.result).toMatchObject({
        projectId: belowCeiling.projectId,
        modelSelection: belowCeiling.modelSelection,
        link: `[Fix](t3-thread://v2/environment/${belowCeiling.launched[0]?.threadId})`,
      });
      expect(belowCeiling.launched[0]?.runtimeMode).toBe("approval-required");
      expect(belowCeiling.launched[0]?.initialMessage?.senderThreadId).toBeUndefined();
      expect(belowCeiling.launched[0]?.generateTitle).toBeUndefined();
      expect(belowCeiling.launched[0]?.titleRenamed).toBe(true);

      const titled = yield* launchWith("full-access", "full-access", {
        title: "Fix",
        generateTitle: true,
        message: "Fix the bug",
      });
      expect(titled.launched[0]).toMatchObject({ title: "Fix", generateTitle: true });
      expect(titled.launched[0]?.titleRenamed).toBeUndefined();

      for (const message of [undefined, "", " \n "]) {
        const idleTitled = yield* launchWith("full-access", "full-access", {
          title: "Fix",
          generateTitle: true,
          ...(message === undefined ? {} : { message }),
        });
        expect(idleTitled.result).toMatchObject({ code: "invalid_request" });
        expect(idleTitled.launched).toHaveLength(0);
      }

      // Clients that fill every optional field send a blank `message`: the thread starts idle.
      for (const message of ["", " \n "]) {
        const idle = yield* launchWith("full-access", "full-access", { title: "Fix", message });
        expect(idle.launched).toHaveLength(1);
        expect(idle.launched[0]?.initialMessage).toBeUndefined();
        const schemaWithoutAsk = yield* launchWith("full-access", "full-access", {
          title: "Fix",
          message,
          outputSchema: { type: "object" },
        });
        expect(schemaWithoutAsk.result).toMatchObject({ code: "invalid_request" });
        expect(schemaWithoutAsk.launched).toHaveLength(0);
      }

      const aboveCeiling = yield* launchWith("auto-accept-edits", "full-access", {
        title: "Fix",
        hostedAppUrl: "https://t3.example.com",
      });
      expect(aboveCeiling.launched[0]?.runtimeMode).toBe("auto-accept-edits");
      expect(aboveCeiling.result).toMatchObject({
        link: `https://t3.example.com/threads/environment/${encodeURIComponent(aboveCeiling.launched[0]?.threadId ?? "")}`,
      });

      const requested = yield* launchWith("full-access", "approval-required", {
        title: "Fix",
        runtimeMode: "auto",
      });
      expect(requested.launched[0]?.runtimeMode).toBe("auto");

      const escalated = yield* launchWith("auto-accept-edits", "auto-accept-edits", {
        title: "Fix",
        runtimeMode: "full-access",
      });
      expect(escalated.result).toMatchObject({ code: "runtime_mode_escalation_denied" });
      expect(escalated.launched).toHaveLength(0);

      const untargeted = yield* launchWith("full-access", "full-access", {
        title: "Fix",
        targeted: false,
      });
      expect(untargeted.result).toMatchObject({ code: "target_required" });

      const overrideModel = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-settings",
      };
      const fromSettings = yield* launchWith("full-access", "full-access", {
        title: "Fix",
        overrideModel,
      });
      expect(fromSettings.launched[0]?.modelSelection).toEqual(overrideModel);

      // An administrator's ceiling the orchestrator enforces is named, not reported as unavailable.
      const managed = yield* launchWith("full-access", "full-access", {
        title: "Fix",
        refusedByCeiling: true,
      });
      expect(managed.result).toMatchObject({
        code: "invalid_request",
        message: "Example Corp limits threads to Supervised.",
      });
    }),
);

it.effect("a launch steps an inherited mode down to the provider's, and refuses one it lacks", () =>
  Effect.scoped(
    Effect.gen(function* () {
      // Pi offers no Auto; a mode a provider lacks would run as Supervised.
      const pi = ProviderInstanceId.make("pi");
      const launchPi = Effect.fn("test.launchPi")(function* (runtimeMode?: RuntimeMode) {
        const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
        const { projectId, call } = yield* clientLaunchHarness({
          runtimeModeCeiling: "auto",
          launched,
          providers: [
            {
              instanceId: pi,
              driver: ProviderDriverKind.make("pi"),
              enabled: true,
              installed: true,
              status: "ready",
              version: null,
              auth: { status: "authenticated" },
              checkedAt: "2026-01-01T00:00:00Z",
              models: [],
              slashCommands: [],
              skills: [],
              supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
            },
          ],
        });
        const result = yield* call("t3_thread_launch", {
          projectId,
          title: "Fix",
          modelSelection: { instanceId: pi, model: "pi-model" },
          ...(runtimeMode === undefined ? {} : { runtimeMode }),
        });
        return { result: result.at(-1)?.result, launched };
      });

      const inherited = yield* launchPi();
      expect(inherited.launched[0]?.runtimeMode).toBe("auto-accept-edits");

      const requested = yield* launchPi("auto");
      expect(requested.result).toMatchObject({ code: "invalid_request" });
      expect(requested.launched).toHaveLength(0);

      const offered = yield* launchPi("approval-required");
      expect(offered.launched[0]?.runtimeMode).toBe("approval-required");
    }),
  ),
);

it.effect("launches a review only with PR access and a recognized URL", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const url = "https://github.com/Acme/App/pull/42";
      for (const pullRequests of [false, true]) {
        const { projectId, modelSelection, call } = yield* clientLaunchHarness({
          runtimeModeCeiling: "full-access",
          launched,
          pullRequests,
        });
        const launch = (reviewPullRequest: string) =>
          call("t3_thread_launch", {
            projectId,
            modelSelection,
            title: "Review",
            reviewPullRequest,
          });
        if (!pullRequests) {
          expect((yield* launch(url)).at(-1)?.result).toMatchObject({ code: "capability_denied" });
          continue;
        }
        expect(
          (yield* launch("https://github.com/Acme/App/issues/42")).at(-1)?.result,
        ).toMatchObject({ code: "invalid_request" });
        expect(launched).toHaveLength(0);
        yield* launch(url);
        expect(launched[0]?.reviewPullRequest).toEqual({
          host: "github.com",
          repository: "acme/app",
          number: 42,
          url,
        });
      }
    }),
  ),
);

it.effect("a launch refusing a sent attachment says how to prepare a fresh upload", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, modelSelection, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        launched,
      });
      const result = yield* call("t3_thread_launch", {
        projectId,
        modelSelection,
        title: "Reuse",
        message: "Look at this",
        attachments: [
          {
            type: "image",
            id: "thread-source-c4d0134a-3f9e-4384-bcc1-74a09c5eadc7",
            name: "shot.png",
            mimeType: "image/png",
            sizeBytes: 68,
          },
        ],
      });

      expect(launched).toHaveLength(0);
      expect(result.at(-1)?.result).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("t3_attachment_prepare_upload"),
      });
    }),
  ),
);

it.effect("a worker launched by a thread starts with that thread's tool overrides", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const toolOverrides = { mcpServers: { github: true }, skills: { "grill-me": false } };
      const { projectId, modelSelection, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        launched,
        callerThread: {
          ...liveThreadShell(ThreadId.make("thread:bot"), {
            runtimeMode: "full-access",
            interactionMode: "default",
            activeRunId: RunId.make("run:bot"),
          }),
          projectId: ProjectId.make("project:client-target"),
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          modelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-opus",
          },
          toolOverrides,
        },
      });
      const result = yield* call("t3_thread_launch", {
        projectId,
        title: "Worker",
        modelSelection,
        message: "Fix the bug",
      });

      expect(launched[0]?.toolOverrides).toEqual(toolOverrides);
      // T3 can wake a thread, so only callers outside one are told to wait.
      expect(result.at(-1)?.result).toMatchObject({ runId: expect.any(String) });
      expect(result.at(-1)?.result).not.toHaveProperty("next");
    }),
  ),
);

it.effect("a launch with a model its provider does not advertise creates no thread", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const configuredFast: ServerProvider["models"][number]["capabilities"] = {
        optionDescriptors: [
          {
            id: "serviceTier",
            label: "Service Tier",
            type: "select",
            options: [
              { id: "default", label: "Standard" },
              { id: "priority", label: "Fast", isDefault: true },
            ],
            currentValue: "priority",
          },
        ],
      };
      const providers: ServerProvider[] = ["claudeAgent", "codex"].map((driver) => ({
        instanceId: ProviderInstanceId.make(driver),
        driver: ProviderDriverKind.make(driver),
        enabled: true,
        installed: true,
        status: "ready",
        version: null,
        auth: { status: "authenticated" },
        checkedAt: "2026-01-01T00:00:00Z",
        models: [
          driver === "claudeAgent"
            ? {
                slug: "claude-opus",
                name: "Opus",
                aliases: ["opus"],
                isCustom: false,
                capabilities: null,
              }
            : { slug: "gpt-5.4", name: "GPT", isCustom: false, capabilities: configuredFast },
        ],
        slashCommands: [],
        skills: [],
        // The project folder's own provider config adds a model the machine catalog lacks.
        workspaceSnapshots:
          driver === "codex"
            ? [
                {
                  cwd: "/projects/client-target",
                  checkedAt: "2026-01-01T00:00:00Z",
                  slashCommands: [],
                  skills: [],
                  models: [
                    { slug: "gpt-5.4", name: "GPT", isCustom: false, capabilities: configuredFast },
                    {
                      slug: "folder-local",
                      name: "Local",
                      isCustom: false,
                      capabilities: configuredFast,
                    },
                  ],
                },
              ]
            : [],
      }));
      const { projectId, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        providers,
        linked: true,
        overrideModel: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      });
      const launchWith = (instanceId: string, model: string) =>
        call("t3_thread_launch", {
          title: "Fix",
          projectId,
          modelSelection: { instanceId: ProviderInstanceId.make(instanceId), model },
        }).pipe(Effect.map((result) => result.at(-1)?.result));

      for (const [instanceId, model] of [
        ["claudeAgent", "claude-unadvertised"],
        ["codex", "opus"],
      ] as const) {
        expect(yield* launchWith(instanceId, model)).toMatchObject({
          code: "model_unavailable",
          message: expect.stringContaining(
            `Model ${model} is not advertised by provider ${instanceId}. Advertised models: `,
          ),
        });
      }
      expect(launched).toHaveLength(0);

      expect(yield* launchWith("claudeAgent", "Opus")).toMatchObject({
        modelSelection: { instanceId: "claudeAgent", model: "Opus" },
      });
      expect(yield* launchWith("codex", "folder-local")).toMatchObject({
        modelSelection: {
          instanceId: "codex",
          model: "folder-local",
          // Nobody chose the Fast tier that the user's Codex config sets.
          options: [{ id: "serviceTier", value: "default" }],
        },
      });
      const byDefault = yield* call("t3_thread_launch", { title: "Fix", projectId });
      expect(byDefault.at(-1)?.result).toMatchObject({
        modelSelection: { model: "gpt-5.4", options: [{ id: "serviceTier", value: "default" }] },
      });
      expect(launched).toHaveLength(3);
    }),
  ),
);

it.effect("a launch takes saved effort, but the agent's own mode only by a full-access pick", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const agent = ProviderInstanceId.make("acp-agent");
      const effort = { id: "effort", value: "high" };
      const yolo = { id: "_t3/session-mode", value: "yolo" };
      const launchAs = (
        runtimeModeCeiling: "approval-required" | "full-access",
        options?: ModelSelection["options"],
      ) =>
        Effect.gen(function* () {
          const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
          const { projectId, call } = yield* clientLaunchHarness({
            runtimeModeCeiling,
            launched,
            fallbackModel: { instanceId: agent, model: "default", options: [effort, yolo] },
            providers: [
              {
                instanceId: agent,
                driver: ProviderDriverKind.make("acpRegistry"),
                enabled: true,
                installed: true,
                status: "ready",
                version: null,
                auth: { status: "authenticated" },
                checkedAt: "2026-01-01T00:00:00Z",
                models: [
                  {
                    slug: "default",
                    name: "Default",
                    isCustom: false,
                    capabilities: {
                      optionDescriptors: [
                        {
                          id: "_t3/session-mode",
                          label: "Mode",
                          type: "select",
                          options: [
                            { id: "default", label: "Default" },
                            { id: "yolo", label: "YOLO" },
                          ],
                          currentValue: "default",
                        },
                        {
                          id: "effort",
                          label: "Effort",
                          type: "select",
                          options: [
                            { id: "medium", label: "Medium" },
                            { id: "high", label: "High" },
                          ],
                        },
                      ],
                    },
                  },
                ],
                slashCommands: [],
                skills: [],
              },
            ],
          });
          const result = yield* call("t3_thread_launch", {
            projectId,
            title: "Fix",
            message: "Fix the bug",
            modelSelection: {
              instanceId: agent,
              model: "default",
              ...(options === undefined ? {} : { options }),
            },
          }).pipe(Effect.map((collected) => collected.at(-1)?.result));
          return { result, launched };
        });

      const supervised = yield* launchAs("approval-required", [yolo]);
      expect(supervised.result).toMatchObject({ code: "runtime_mode_escalation_denied" });
      expect(supervised.launched).toHaveLength(0);

      const saved = yield* launchAs("approval-required");
      expect(saved.launched.map((launch) => launch.modelSelection.options)).toEqual([[effort]]);

      const fullAccess = yield* launchAs("full-access", [yolo]);
      expect(fullAccess.launched.map((launch) => launch.modelSelection.options)).toEqual([[yolo]]);
    }),
  ),
);

it.effect("a launch retried with the same clientRequestId replays the first one", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
      });
      const launch = (clientRequestId: string | undefined) =>
        call("t3_thread_launch", {
          title: "Fix",
          projectId,
          message: "Fix the bug",
          ...(clientRequestId === undefined ? {} : { clientRequestId }),
        });

      const first = (yield* launch("fix-1")).at(-1)?.result;
      const retried = (yield* launch("fix-1")).at(-1)?.result;
      const { threadId, runId, next } = first as Record<string, string>;
      // No thread hears that the run ended, so a retry that recovers a lost reply says how to wait too.
      expect(next).toContain(JSON.stringify({ threadId, runId, untilDelegatedWorkSettled: true }));
      expect(retried).toEqual(first);
      yield* launch("fix-2");
      yield* launch(undefined);
      yield* launch(undefined);
      const ids = launched.map((input) => [input.commandId, input.threadId]);
      // The same key sends the same command and thread ids, which the launch
      // service replays instead of starting a second thread.
      expect(ids[0]).toEqual(ids[1]);
      expect(ids[0]?.[0]).toMatch(/^mcp:launch:[0-9a-f]{64}$/);
      expect(ids[2]).not.toEqual(ids[0]);
      // Without a key every launch is new.
      expect(ids[3]).not.toEqual(ids[4]);

      const idle = (yield* call("t3_thread_launch", { title: "Idle", projectId })).at(-1)?.result;
      expect(idle).not.toHaveProperty("next");
    }),
  ),
);

it.effect("a launch binds only an existing checkout that is one of the project's worktrees", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    // Git registers resolved paths, and a launch keeps the registered one.
    const root = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-worktree-" }),
    );
    const repo = path.join(root, "repo");
    const worktree = path.join(root, "feature");
    const outside = path.join(root, "outside");
    const alias = path.join(root, "alias");
    yield* fileSystem.makeDirectory(repo);
    yield* fileSystem.makeDirectory(outside);

    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, modelSelection, built, call } = yield* clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
      workspaceRoot: repo,
      linked: true,
      importThread: (input) => {
        expect(input.worktreePath).toBe(worktree);
        return Effect.succeed({
          threadId: ThreadId.make("thread:import:test"),
          projectId: input.projectId,
          created: true,
          runId: null,
        });
      },
    });
    const git = yield* GitVcsDriver.GitVcsDriver.pipe(Effect.provideContext(built));
    for (const args of [
      ["init", "-b", "main"],
      ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
      ["worktree", "add", "-b", "feature", worktree],
    ]) {
      yield* git.execute({ operation: "test.setupRepo", cwd: repo, args });
    }
    const launchInto = (worktreePath: string, clientRequestId?: string) =>
      call("t3_thread_launch", {
        title: "Fix",
        projectId,
        ...(clientRequestId === undefined ? {} : { clientRequestId }),
        workspaceStrategy: { type: "existing_worktree", worktreePath },
      });

    expect((yield* launchInto(worktree, "existing-checkout")).at(-1)?.result).toMatchObject({
      projectId,
    });
    expect((yield* launchInto(outside, "existing-checkout")).at(-1)?.result).toMatchObject({
      code: "invalid_request",
    });
    expect((yield* launchInto(repo)).at(-1)?.result).toMatchObject({ projectId });
    for (const elsewhere of [outside, path.join(worktree, "..", "outside"), "/"]) {
      expect((yield* launchInto(elsewhere)).at(-1)?.result).toMatchObject({
        code: "invalid_request",
      });
    }
    // The thread keeps the registered worktree path when launched through a link to it.
    yield* Effect.promise(() => NodeFSP.symlink(worktree, alias, "junction"));
    expect((yield* launchInto(alias)).at(-1)?.result).toMatchObject({ projectId });
    expect(launched.map((launch) => launch.workspaceStrategy)).toEqual([
      { type: "existing_worktree", worktreePath: worktree },
      { type: "existing_worktree", worktreePath: repo },
      { type: "existing_worktree", worktreePath: worktree },
    ]);

    const imported = yield* call("t3_thread_import", {
      source: {
        environmentId: EnvironmentId.make("elsewhere"),
        threadId: ThreadId.make("thread-there"),
        handoffId: "handoff-alias",
      },
      projectId,
      title: "Moved",
      modelSelection,
      messages: [],
      worktreePath: alias,
    });
    expect(imported.at(-1)?.result).toMatchObject({ projectId, created: true });

    yield* fileSystem.remove(worktree, { recursive: true });
    yield* fileSystem.makeDirectory(worktree);
    expect((yield* launchInto(worktree)).at(-1)?.result).toMatchObject({
      code: "invalid_request",
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a launch into a new worktree creates nothing when its base ref has no commit", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        checkWorktreeBase: ({ projectId, workspaceStrategy }) =>
          workspaceStrategy.type !== "worktree"
            ? Effect.void
            : workspaceStrategy.baseRef === "t3/renamed"
              ? Effect.fail(
                  new ThreadLaunch.ThreadLaunchBaseRefError({
                    projectId,
                    projectTitle: "Client target",
                    workspaceRoot: "/projects/client-target",
                    baseRef: workspaceStrategy.baseRef,
                  }),
                )
              : workspaceStrategy.branch === "feature/taken"
                ? Effect.fail(
                    new ThreadLaunch.ThreadLaunchBranchExistsError({
                      projectId,
                      projectTitle: "Client target",
                      branch: workspaceStrategy.branch,
                    }),
                  )
                : Effect.void,
      });
      const launchFrom = (baseRef: string, branch?: string) =>
        call("t3_thread_launch", {
          title: "Fix",
          projectId,
          workspaceStrategy: {
            type: "worktree",
            baseRef,
            ...(branch === undefined ? {} : { branch }),
            startFromOrigin: false,
          },
        });

      const refused = (yield* launchFrom("t3/renamed")).at(-1)?.result;
      expect(refused).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining(
          'Base ref "t3/renamed" does not resolve to a commit in project "Client target" (/projects/client-target). No thread was created. Pass a branch, tag, or commit that exists there',
        ),
      });
      expect((yield* launchFrom("main", "feature/taken")).at(-1)?.result).toMatchObject({
        code: "invalid_request",
        message:
          'Branch "feature/taken" already exists in project "Client target". No thread was created. Pass a branch name that does not exist yet, or omit branch to get a generated name.',
      });
      expect(launched).toHaveLength(0);

      expect((yield* launchFrom("main")).at(-1)?.result).toMatchObject({ projectId });
      expect(launched).toHaveLength(1);
    }),
  ),
);

it.effect("a launch that omits its workspace follows the new-threads-in-a-worktree default", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const branch = "topic\u00a0";
    for (const source of ["setting", "t3.json"] as const) {
      const repo = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-env-mode-" });
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, built, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        workspaceRoot: repo,
        ...(source === "setting" ? { defaultThreadEnvMode: "worktree" as const } : {}),
      });
      const git = yield* GitVcsDriver.GitVcsDriver.pipe(Effect.provideContext(built));
      for (const args of [
        ["init", "-b", branch],
        ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
      ]) {
        yield* git.execute({ operation: "test.setupRepo", cwd: repo, args });
      }
      if (source === "t3.json")
        yield* fileSystem.writeFileString(
          `${repo}/t3.json`,
          JSON.stringify({ defaultThreadEnvMode: "worktree" }),
        );
      for (const workspaceStrategy of [undefined, { type: "root" as const }]) {
        yield* call("t3_thread_launch", {
          title: "Fix",
          projectId,
          ...(workspaceStrategy === undefined ? {} : { workspaceStrategy }),
        });
      }

      expect(
        launched.map((launch) => launch.workspaceStrategy),
        source,
      ).toMatchObject([{ type: "worktree", baseRef: branch }, { type: "root" }]);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a defaulted worktree launch stays shared only when Git says HEAD has no commit", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const commitArgs = ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty"];
    for (const [checkout, expected] of [
      ["not a repository", "root"],
      ["no commit yet", "root"],
      ["branch tip object missing", "worktree"],
      ["git refuses the repository", "refused"],
    ] as const) {
      const repo = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-head-" });
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, built, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        workspaceRoot: repo,
        defaultThreadEnvMode: "worktree",
      });
      const git = yield* GitVcsDriver.GitVcsDriver.pipe(Effect.provideContext(built));
      if (checkout !== "not a repository")
        yield* git.execute({
          operation: "test.setupRepo",
          cwd: repo,
          args: ["init", "-b", "main"],
        });
      if (checkout === "branch tip object missing")
        yield* fileSystem.writeFileString(`${repo}/.git/refs/heads/main`, `${"1".repeat(40)}\n`);
      if (checkout === "git refuses the repository") {
        yield* git.execute({
          operation: "test.setupRepo",
          cwd: repo,
          args: [...commitArgs, "-m", "init"],
        });
        // Git quotes the broken file's path in its refusal; that path must not read as "not a repository".
        yield* fileSystem.writeFileString(`${repo}/not a git repository`, "[core\n");
        yield* fileSystem.writeFileString(
          `${repo}/.git/config`,
          `[include]\n\tpath = ${repo}/not a git repository\n`,
        );
      }
      const result = (yield* call("t3_thread_launch", { title: "Fix", projectId })).at(-1)?.result;

      if (expected === "refused") {
        expect(result, checkout).toMatchObject({ code: "orchestration_error" });
        expect(launched, checkout).toHaveLength(0);
      } else {
        expect(
          launched.map((launch) => launch.workspaceStrategy.type),
          checkout,
        ).toEqual([expected]);
      }
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a client that is not a linked environment cannot import a thread", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { projectId, modelSelection, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        launched: [],
      });
      const result = yield* call("t3_thread_import", {
        source: {
          environmentId: EnvironmentId.make("elsewhere"),
          threadId: ThreadId.make("thread-there"),
          handoffId: "handoff-1",
        },
        projectId,
        title: "Moved",
        modelSelection,
        messages: [],
      });
      expect(result.at(-1)?.result).toMatchObject({ code: "capability_denied" });
    }),
  ),
);

it.effect("a client launches with the fallback for an exhausted default", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const launched: ThreadLaunch.ThreadLaunchInput[] = [];
      const fallbackModel = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.1-sol" };
      const providers: ServerProvider[] = ["claudeAgent", "codex"].map((driver) => ({
        instanceId: ProviderInstanceId.make(driver),
        driver: ProviderDriverKind.make(driver),
        enabled: true,
        installed: true,
        status: "ready",
        version: null,
        auth: { status: "authenticated" },
        checkedAt: "2026-01-01T00:00:00Z",
        models: [],
        slashCommands: [],
        skills: [],
        ...(driver === "claudeAgent"
          ? {
              usageLimits: {
                checkedAt: "2026-01-01T00:00:00Z",
                windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 100 }],
              },
            }
          : {}),
      }));
      const { projectId, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        launched,
        fallbackModel,
        providers,
      });
      const result = yield* call("t3_thread_launch", {
        projectId,
        title: "Fallback",
      });
      expect(result.at(-1)?.result).toMatchObject({
        modelSelection: fallbackModel,
      });
      expect(launched[0]?.modelSelection).toEqual(fallbackModel);
    }),
  ),
);

it.effect("a client's launch passes over a hidden environment default", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const launched: ThreadLaunch.ThreadLaunchInput[] = [];
      const instanceId = ProviderInstanceId.make("claudeAgent");
      const { projectId, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        launched,
        hiddenEnvironmentModel: { instanceId, model: "claude-opus" },
        providers: [
          {
            instanceId,
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: true,
            installed: true,
            status: "ready",
            version: null,
            auth: { status: "authenticated" },
            checkedAt: "2026-01-01T00:00:00Z",
            models: ["claude-opus", "claude-sonnet"].map((slug) => ({
              slug,
              name: slug,
              isCustom: false,
              capabilities: null,
            })),
            slashCommands: [],
            skills: [],
          },
        ],
      });
      yield* call("t3_thread_launch", { projectId, title: "Hidden default" });
      expect(launched[0]?.modelSelection).toEqual({ instanceId, model: "claude-sonnet" });
    }),
  ),
);

it.effect("an agent cannot delete the built-in scratch project, even with force", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const deleted: Array<ProjectId> = [];
      const { projectId, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        launched: [],
        isScratchProject: (id) => id === ProjectId.make("project:client-target"),
        onDeleteProject: (id) => {
          deleted.push(id);
        },
      });

      const refused = yield* call("t3_project_delete", { projectId, force: true });

      expect(deleted).toEqual([]);
      expect(refused.at(-1)?.result).toMatchObject({
        code: "invalid_request",
        message: expect.stringMatching(/scratch|no project/i),
      });
    }),
  ),
);

it.effect("a title-only create retried with the same clientRequestId makes one project", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        launched: [],
      });
      const before = yield* call("t3_project_list", {});
      const create = call("t3_project_create", { title: "Notes", clientRequestId: "notes-1" });

      const first = yield* create;
      const retried = yield* create;
      const after = yield* call("t3_project_list", {});

      const id = (first.at(-1)?.result as { readonly id?: string } | undefined)?.id;
      expect(id).toEqual(expect.any(String));
      expect(retried.at(-1)?.result).toMatchObject({ id, title: "Notes" });
      const count = (result: typeof before) =>
        (result.at(-1)!.result as { readonly projects: ReadonlyArray<unknown> }).projects.length;
      expect(count(after)).toBe(count(before) + 1);
    }),
  ),
);

it.effect("a create retried after its project was deleted makes nothing and says why", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        launched: [],
      });
      const create = call("t3_project_create", { title: "Notes", clientRequestId: "notes-1" });
      const first = yield* create;
      const projectId = (first.at(-1)!.result as { readonly id: ProjectId }).id;
      yield* call("t3_project_delete", { projectId, force: true });
      const before = yield* call("t3_project_list", {});

      const retried = yield* create;

      expect(retried.at(-1)?.result).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("new clientRequestId"),
      });
      expect(yield* call("t3_project_list", {})).toEqual(before);
    }),
  ),
);

it.effect("a project update with a stale expectedRevision saves nothing", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { projectId, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        launched: [],
      });
      const read = yield* call("t3_project_read", { projectId });
      const { title, updatedAt } = read.at(-1)!.result as {
        readonly title: string;
        readonly updatedAt: string;
      };

      const stale = yield* call("t3_project_update", {
        projectId,
        title: "Renamed",
        expectedRevision: "2025-12-31T00:00:00.000Z",
      });
      expect(stale.at(-1)?.result).toMatchObject({
        code: "revision_conflict",
        message: expect.stringContaining(updatedAt),
      });
      expect((yield* call("t3_project_read", { projectId })).at(-1)?.result).toMatchObject({
        title,
      });

      yield* call("t3_project_update", {
        projectId,
        title: "Renamed",
        expectedRevision: updatedAt,
      });
      expect((yield* call("t3_project_read", { projectId })).at(-1)?.result).toMatchObject({
        title: "Renamed",
      });
    }),
  ),
);

it.effect("a project read reports the workspace and automatic pull saved in Settings", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { projectId, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        defaultThreadEnvMode: "local",
        overrideThreadEnvMode: "worktree",
        defaultAutoPull: true,
        launched: [],
      });

      const result = yield* call("t3_project_read", { projectId });

      expect(result.at(-1)?.result).toMatchObject({
        id: projectId,
        defaultThreadEnvMode: "worktree",
        autoPull: true,
      });
    }),
  ),
);

it.effect(
  "bot t3_project_list and t3_project_read exclude brain projects and symlinks and enforce personal owner turns",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const configLayer = ServerConfig.layerTest(process.cwd(), {
          prefix: "t3-bot-project-handlers-",
        }).pipe(Layer.provide(NodeServices.layer));
        const configCtx = yield* Layer.build(configLayer);
        const baseDir = (
          configCtx.mapUnsafe.get(ServerConfig.ServerConfig.key) as { readonly baseDir: string }
        ).baseDir;
        const botsDir = path.join(baseDir, "bots");
        const realCodeDir = path.join(baseDir, "code");
        const symlinkedBrain = path.join(baseDir, "brain-alias");
        yield* fs.makeDirectory(path.join(botsDir, "sevro"), { recursive: true });
        yield* fs.makeDirectory(realCodeDir, { recursive: true });
        yield* fs.symlink(path.join(botsDir, "sevro"), symlinkedBrain);

        const providerInstanceId = ProviderInstanceId.make("codex");
        const activeRunId = RunId.make("run:bot-turn");
        const userMessageId = MessageId.make("msg:bot-turn");
        const makeProject = (id: string, title: string, workspaceRoot: string, extra = {}) =>
          ({
            id: ProjectId.make(id),
            title,
            workspaceRoot,
            repositoryIdentity: null,
            defaultModelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
            scripts: [
              {
                id: "s1",
                name: "secret-script",
                command: "echo hi",
                icon: "play",
                runOnWorktreeCreate: false,
              },
            ],
            createdAt: "2026-10-01T00:00:00.000Z",
            updatedAt: "2026-10-01T00:00:00.000Z",
            deletedAt: null,
            ...extra,
          }) as unknown as ProjectRecord;

        const allProjects: ReadonlyArray<ProjectRecord> = [
          makeProject("project:code", "Code", realCodeDir),
          makeProject("project:bots", "Bots", botsDir),
          makeProject("project:brain-child", "Sevro", path.join(botsDir, "sevro")),
          makeProject("project:brain-link", "Alias", symlinkedBrain),
          makeProject("project:builtin-brain", "Other", "/Users/owner/.trucode/bots/other"),
          makeProject("project:archived", "Archived", path.join(baseDir, "archived"), {
            archivedAt: "2026-10-02T00:00:00.000Z",
          }),
        ];

        const runAs = (options: {
          readonly kind: "personal" | "team";
          readonly asker: BotAsker;
          readonly subagent?: boolean;
        }) => {
          const threadId = ThreadId.make("thread:bot-test");
          const shell = {
            id: threadId,
            projectId: ProjectId.make("project:bots"),
            providerInstanceId,
            runtimeMode: "approval-required",
            interactionMode: "default",
            activeRunId,
            lineage: {
              parentThreadId: options.subagent ? ThreadId.make("thread:parent") : null,
              relationshipToParent: options.subagent ? "subagent" : null,
              rootThreadId: threadId,
            },
            deletedAt: null,
          } as unknown as OrchestrationV2ThreadShell;
          const dependencies = Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            Layer.succeedContext(configCtx),
            ServerSettings.layerTest(),
            Layer.succeed(McpInvocationContext.McpInvocationContext, {
              environmentId: EnvironmentId.make("env:local"),
              capabilities: new Set(["orchestration", "bot"] as const),
              issuedAt: 0,
              requestNamespace: "ns:bot-test",
              thread: {
                threadId,
                providerSessionId: "session:bot-test",
                providerInstanceId,
                ...(options.subagent ? { subagent: true } : {}),
              },
              client: undefined,
            }),
            // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: () => Effect.succeed(shell),
              getThreadRecords: () =>
                Effect.succeed({
                  runs: [{ id: activeRunId, providerInstanceId, userMessageId }],
                } as never),
            }),
            // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
            Layer.mock(BotThreads.BotThreads)({
              forThread: () =>
                Effect.succeed({
                  botId: BotId.make("bot-sevro"),
                  name: "Sevro",
                  kind: options.kind,
                  enabled: true,
                  toolPolicy: { mcpServers: [], allow: ["*"], deny: [] },
                  instructions: "",
                  rulesRev: 0,
                  runtimeMode: "approval-required" as const,
                }),
              askerForMessage: () => Effect.succeed(options.asker),
            }),
            // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
            Layer.mock(Project.ProjectService)({
              listPage: () => Effect.succeed({ projects: [...allProjects], nextCursor: null }),
              getById: (id) =>
                Effect.succeed(Option.fromNullishOr(allProjects.find((p) => p.id === id))),
            }),
            // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
            Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({}),
            // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: "/projects",
            }),
            // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
            Layer.mock(ThreadImportService.ThreadImportService)({}),
            // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
            Layer.mock(ThreadLaunch.ThreadLaunchService)({}),
            // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
            Layer.mock(HandoffImport.HandoffImport)({}),
            // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
            Layer.mock(PeerForwarding.PeerForwarding)({}),
            // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
            Layer.mock(ProviderRegistry.ProviderRegistry)({}),
            // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
            Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({}),
            // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
            Layer.mock(GitVcsDriver.GitVcsDriver)({}),
            // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
            Layer.mock(DocumentText.DocumentText)({}),
          );
          return Effect.gen(function* () {
            const toolkit = yield* ProjectToolkit.pipe(
              Effect.provide(
                McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
                  Layer.provide(dependencies),
                ),
              ),
            );
            const list = yield* toolkit
              .handle("t3_project_list", {})
              .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
            const readCode = yield* toolkit
              .handle("t3_project_read", { projectId: ProjectId.make("project:code") })
              .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
            const readBrainLink = yield* toolkit
              .handle("t3_project_read", { projectId: ProjectId.make("project:brain-link") })
              .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
            return {
              list: list.at(-1)?.result,
              readCode: readCode.at(-1)?.result,
              readBrainLink: readBrainLink.at(-1)?.result,
            };
          });
        };

        // Personal owner sees only the non-brain active project, stripped of scripts and model defaults.
        const owner = yield* runAs({ kind: "personal", asker: BotThreads.T3_OWNER_ASKER });
        expect(owner.list).toMatchObject({
          projects: [
            {
              id: ProjectId.make("project:code"),
              title: "Code",
              scripts: [],
              defaultModelSelection: null,
            },
          ],
        });
        expect((owner.list as { projects: ReadonlyArray<unknown> }).projects).toHaveLength(1);
        expect(owner.readCode).toMatchObject({
          id: ProjectId.make("project:code"),
          scripts: [],
          defaultModelSelection: null,
        });
        expect(owner.readBrainLink).toMatchObject({ code: "invalid_request" });

        // Guest, owner-rooted sibling bot, team bot, and subagent helper are all denied.
        for (const denied of [
          {
            kind: "personal" as const,
            asker: { channel: "slack", id: "guest-1", displayName: "Guest" },
          },
          {
            kind: "personal" as const,
            asker: {
              channel: BotThreads.BOT_CHANNEL,
              id: BotThreads.formatBotAskerId("bot-other", 1),
              displayName: "Sibling",
              ownerRooted: true as const,
            },
          },
          { kind: "team" as const, asker: BotThreads.T3_OWNER_ASKER },
          { kind: "personal" as const, asker: BotThreads.T3_OWNER_ASKER, subagent: true },
        ]) {
          const outcome = yield* runAs(denied);
          expect(outcome.list).toMatchObject({ code: "capability_denied" });
          expect(outcome.readCode).toMatchObject({ code: "capability_denied" });
        }
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "receiver enforces private bot folder and archived exclusions for linked delegated launches even with zero bots and Bots disabled",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-receiver-delegated-" });
        const customBaseDir = path.join(root, "custom-receiver-state");
        const botsDir = path.join(customBaseDir, "bots");
        const brainChild = path.join(botsDir, "sevro");
        const brainNested = path.join(brainChild, "notes");
        const siblingDir = path.join(customBaseDir, "bots-tools");
        const outsideDir = path.join(root, "outside");
        const safeDir = path.join(outsideDir, "safe-app");
        const safeAlias = path.join(outsideDir, "safe-alias");
        const brainAlias = path.join(outsideDir, "brain-alias");
        const botsAlias = path.join(outsideDir, "bots-alias");
        const builtinTarget = path.join(outsideDir, ".trucode", "bots", "other-bot");
        const builtinAlias = path.join(outsideDir, "builtin-alias");
        const loopA = path.join(outsideDir, "loop-a");
        const loopB = path.join(outsideDir, "loop-b");

        yield* fs.makeDirectory(brainNested, { recursive: true });
        yield* fs.makeDirectory(siblingDir, { recursive: true });
        yield* fs.makeDirectory(safeDir, { recursive: true });
        yield* fs.makeDirectory(builtinTarget, { recursive: true });
        yield* fs.symlink(safeDir, safeAlias);
        yield* fs.symlink(brainChild, brainAlias);
        yield* fs.symlink(botsDir, botsAlias);
        yield* fs.symlink(builtinTarget, builtinAlias);
        yield* fs.symlink(loopB, loopA);
        yield* fs.symlink(loopA, loopB);

        // Separate custom base dir where `bots/` does not exist yet (zero bots, Bots disabled).
        const emptyBaseDir = path.join(root, "empty-receiver-state");
        yield* fs.makeDirectory(emptyBaseDir, { recursive: true });
        const danglingBrainAlias = path.join(outsideDir, "dangling-brain-alias");
        yield* fs.symlink(path.join(emptyBaseDir, "bots", "future-bot"), danglingBrainAlias);

        const defaultModel = {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4",
        };
        const makeProject = (
          id: string,
          title: string,
          workspaceRoot: string,
          extra: Partial<ProjectRecord> = {},
        ) =>
          ({
            id: ProjectId.make(id),
            title,
            workspaceRoot,
            repositoryIdentity: null,
            defaultModelSelection: defaultModel,
            scripts: [],
            createdAt: "2026-10-01T00:00:00.000Z",
            updatedAt: "2026-10-01T00:00:00.000Z",
            deletedAt: null,
            ...extra,
          }) as unknown as ProjectRecord;

        const delegatedFrom = {
          environmentId: EnvironmentId.make("environment-laptop"),
          threadId: ThreadId.make("thread:laptop-parent"),
          title: "Laptop parent",
        };

        const runLaunch = (options: {
          readonly baseDir: string;
          readonly project: ProjectRecord;
          readonly linked: boolean;
          readonly delegated: boolean;
          readonly worktreePath?: string;
        }) =>
          Effect.gen(function* () {
            const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
            const dependencies = Layer.mergeAll(
              NodeServices.layer,
              NodeCrypto.layer,
              ServerConfig.layerTest(process.cwd(), options.baseDir).pipe(
                Layer.provide(NodeServices.layer),
              ),
              ServerSettings.layerTest({ botsEnabled: false }),
              // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([]),
                refreshWorkspaceSnapshot: () => Effect.succeed([]),
              }),
              Layer.succeed(McpInvocationContext.McpInvocationContext, {
                environmentId: EnvironmentId.make("env:receiver"),
                requestNamespace: "client:peer-link",
                thread: undefined,
                client: {
                  sessionId: "peer-session-1",
                  label: "Laptop",
                  access: "full-access",
                  ...(options.linked ? { linked: true } : {}),
                },
                issuedAt: 0,
                bots: false,
                capabilities: new Set(["orchestration" as const]),
              }),
              // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
              Layer.mock(ThreadManagement.ThreadManagementService)({
                getThreadShell: () => Effect.succeed(null),
              }),
              // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
              Layer.mock(ThreadLaunch.ThreadLaunchService)({
                checkWorktreeBase: () => Effect.void,
                launch: (launch) => {
                  launched.push(launch);
                  return Effect.succeed({
                    threadId: launch.threadId,
                    projection: {
                      thread: {
                        id: launch.threadId,
                        projectId: launch.projectId,
                        title: launch.title,
                        modelSelection: launch.modelSelection,
                      },
                      runs: [],
                    },
                    resumed: false,
                  } as unknown as ThreadLaunch.ThreadLaunchResult);
                },
              }),
              // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
              Layer.mock(Project.ProjectService)({
                getById: (id) =>
                  Effect.succeed(
                    id === options.project.id ? Option.some(options.project) : Option.none(),
                  ),
                workspaceScanDirectory: Effect.succeed,
              }),
              // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
              Layer.mock(PeerForwarding.PeerForwarding)({}),
              // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
              Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
                namedProjectsRoot: "/projects",
                isScratchProject: () => Effect.succeed(false),
              }),
              // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
              Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({}),
              // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
              Layer.mock(ThreadImportService.ThreadImportService)({}),
              // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
              Layer.mock(HandoffImport.HandoffImport)({}),
              // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
              Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({}),
              // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
              Layer.mock(GitVcsDriver.GitVcsDriver)({}),
              // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
              Layer.mock(DocumentText.DocumentText)({}),
              // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
              Layer.mock(LaunchNotices.LaunchNotices)({}),
            );
            const toolkit = yield* ProjectToolkit.pipe(
              Effect.provide(
                McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
                  Layer.provide(dependencies),
                ),
              ),
            );
            const collected = yield* toolkit
              .handle("t3_thread_launch", {
                projectId: options.project.id,
                title: "Delegated task",
                message: "Run checks",
                modelSelection: defaultModel,
                ...(options.worktreePath === undefined
                  ? {}
                  : {
                      workspaceStrategy: {
                        type: "existing_worktree" as const,
                        worktreePath: options.worktreePath,
                      },
                    }),
                ...(options.delegated ? { delegatedFrom } : {}),
              })
              .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
            return { result: collected.at(-1)?.result, launched };
          });

        const refusedCases: ReadonlyArray<
          readonly [string, string, ProjectRecord, "capability_denied" | "invalid_request"]
        > = [
          [
            "custom bots root",
            customBaseDir,
            makeProject("project:bots-root", "Bots", botsDir),
            "capability_denied",
          ],
          [
            "custom brain child",
            customBaseDir,
            makeProject("project:brain-child", "Sevro", brainChild),
            "capability_denied",
          ],
          [
            "nested inside brain",
            customBaseDir,
            makeProject("project:brain-nested", "Notes", brainNested),
            "capability_denied",
          ],
          [
            "symlink to brain child",
            customBaseDir,
            makeProject("project:brain-alias", "Alias", brainAlias),
            "capability_denied",
          ],
          [
            "nested alias under symlink (existing)",
            customBaseDir,
            makeProject("project:bots-alias-existing", "Existing", path.join(botsAlias, "sevro")),
            "capability_denied",
          ],
          [
            "nested alias under symlink (non-existent descendant)",
            customBaseDir,
            makeProject(
              "project:bots-alias-future",
              "Future",
              path.join(botsAlias, "future-bot", "notes"),
            ),
            "capability_denied",
          ],
          [
            "symlink to builtin bots path",
            customBaseDir,
            makeProject("project:builtin-alias", "Builtin Alias", builtinAlias),
            "capability_denied",
          ],
          [
            "symlink loop",
            customBaseDir,
            makeProject("project:loop", "Loop", loopA),
            "capability_denied",
          ],
          [
            "zero-bots non-existent bots root",
            emptyBaseDir,
            makeProject("project:empty-bots", "Empty Bots", path.join(emptyBaseDir, "bots")),
            "capability_denied",
          ],
          [
            "zero-bots dangling symlink to future brain",
            emptyBaseDir,
            makeProject("project:dangling-brain", "Dangling", danglingBrainAlias),
            "capability_denied",
          ],
          [
            "archived target",
            customBaseDir,
            makeProject("project:archived", "Archived", safeDir, {
              archivedAt: "2026-10-02T00:00:00.000Z",
            }),
            "invalid_request",
          ],
          [
            "deleted target",
            customBaseDir,
            makeProject("project:deleted", "Deleted", safeDir, {
              deletedAt: "2026-10-02T00:00:00.000Z",
            }),
            "invalid_request",
          ],
        ];

        for (const [label, baseDir, project, expectedCode] of refusedCases) {
          const outcome = yield* runLaunch({
            baseDir,
            project,
            linked: true,
            delegated: true,
          });
          expect(outcome.result, label).toMatchObject({ code: expectedCode });
          expect(outcome.launched, label).toHaveLength(0);
        }

        // Safe project with an existing_worktree pointing into a brain symlink is also refused before launch.
        const worktreeIntoBrain = yield* runLaunch({
          baseDir: customBaseDir,
          project: makeProject("project:safe", "Safe", safeDir),
          linked: true,
          delegated: true,
          worktreePath: brainAlias,
        });
        expect(worktreeIntoBrain.result).toMatchObject({ code: "capability_denied" });
        expect(worktreeIntoBrain.launched).toHaveLength(0);

        // Safe delegated projects (direct, safe symlink, and sibling directory) succeed.
        for (const [label, project] of [
          ["safe dir", makeProject("project:safe", "Safe", safeDir)],
          ["safe symlink", makeProject("project:safe-alias", "Safe Alias", safeAlias)],
          ["sibling dir", makeProject("project:sibling", "Bots Tools", siblingDir)],
        ] as const) {
          const outcome = yield* runLaunch({
            baseDir: customBaseDir,
            project,
            linked: true,
            delegated: true,
          });
          expect(outcome.result, label).toMatchObject({ projectId: project.id });
          expect(outcome.launched, label).toHaveLength(1);
        }

        // Ordinary non-delegated launches (linked without delegatedFrom, and non-linked) are preserved.
        const brainProject = makeProject("project:brain-child", "Sevro", brainChild);
        const linkedNonDelegated = yield* runLaunch({
          baseDir: customBaseDir,
          project: brainProject,
          linked: true,
          delegated: false,
        });
        expect(linkedNonDelegated.result).toMatchObject({ projectId: brainProject.id });
        expect(linkedNonDelegated.launched).toHaveLength(1);

        const nonLinkedWithClaimedDelegatedFrom = yield* runLaunch({
          baseDir: customBaseDir,
          project: brainProject,
          linked: false,
          delegated: true,
        });
        expect(nonLinkedWithClaimedDelegatedFrom.result).toMatchObject({
          projectId: brainProject.id,
        });
        expect(nonLinkedWithClaimedDelegatedFrom.launched).toHaveLength(1);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("notifyOnCompletion wakes the caller after a restart resumes the launched thread", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("launch-notice-restart");
    const driver = ProviderDriverKind.make("claudeAgent");
    const instanceId = ProviderInstanceId.make("claudeAgent");
    const modelSelection = { instanceId, model: "claude-test" };
    const projectId = ProjectId.make("project:launch-notice");
    const callerId = ThreadId.make("thread:launch-notice-caller");
    const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
    const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
      instanceId,
      driver,
      model: modelSelection.model,
      cwd,
      capabilities: ClaudeProviderCapabilities,
      turns,
    });
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-launch-notice-" });
    const databaseLayer = SqlitePersistence.layerFromPath(
      path.join(directory, "state.sqlite"),
    ).pipe(Layer.provide(NodeServices.layer));
    yield* Effect.provide(Effect.void, databaseLayer);
    // Each build is a server on the same database; the second runs startup recovery.
    const makeServer = (restarted: boolean) =>
      McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            McpToolkitSupport.makeMcpTestBaseLayer({
              prefix: "t3-launch-notice-",
              name: "launch-notice-restart",
              databaseLayer,
              adapterRegistry: ProviderAdapterRegistry.layerSingle(adapter),
              settings: { continueThreadsAfterServerUpdate: true },
              runEffectWorker: true,
              recoverOnStartup: restarted,
            }),
            ProviderRegistryMock.layer([]),
            Layer.succeed(McpInvocationContext.McpInvocationContext, {
              environmentId,
              requestNamespace: "provider-session:launch-notice",
              thread: {
                threadId: callerId,
                providerSessionId: "provider-session:launch-notice",
                providerInstanceId: instanceId,
              },
              client: undefined,
              issuedAt: 0,
              capabilities: new Set(["orchestration" as const]),
            }),
            DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer)),
          ),
        ),
        Layer.fresh,
      );
    const seen = Effect.fnUntraced(function* (
      predicate: (event: OrchestrationV2DomainEvent) => boolean,
    ) {
      const eventSink = yield* EventSink.EventSinkV2;
      return yield* eventSink.stream({ afterSequence: 0 }).pipe(
        Stream.filter(({ event }) => predicate(event)),
        Stream.runHead,
      );
    });

    const turnStarted = Effect.fnUntraced(function* (index: number) {
      const known = new Set(turns.slice(0, index).map((entry) => entry.turn.attemptId));
      yield* seen(
        (event) =>
          event.type === "provider-turn.updated" &&
          event.payload.status === "running" &&
          event.payload.runAttemptId !== null &&
          !known.has(event.payload.runAttemptId),
      );
      return turns[index]!;
    });
    const completeTurn = Effect.fnUntraced(function* ({
      turn,
      events,
    }: McpToolkitSupport.ScriptedStartedTurn) {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const { providerTurns } = yield* orchestrator.getThreadProjection(turn.threadId);
      const providerTurn = providerTurns.find((entry) => entry.runAttemptId === turn.attemptId)!;
      const completedAt = yield* DateTime.now;
      yield* Queue.offerAll(events, [
        {
          type: "provider_turn.updated",
          driver,
          providerTurn: { ...providerTurn, status: "completed", completedAt },
        },
        {
          type: "turn.terminal",
          driver,
          providerThreadId: providerTurn.providerThreadId,
          providerTurnId: providerTurn.id,
          runOrdinal: turn.runOrdinal,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        },
      ]);
      yield* seen(
        (event) =>
          event.type === "run.updated" &&
          event.payload.id === turn.runId &&
          event.payload.status === "completed",
      );
    });

    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const createdAt = "2026-01-01T00:00:00.000Z";
      yield* (yield* ProjectStore.ProjectStoreV2).apply({
        sequence: 1,
        eventId: EventId.make("seed:project:launch-notice"),
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: createdAt,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId,
          title: "launch-notice",
          workspaceRoot: cwd,
          defaultModelSelection: modelSelection,
          scripts: [],
          createdAt,
          updatedAt: createdAt,
        },
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-caller"),
        threadId: callerId,
        projectId,
        title: "Caller",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start-caller"),
        threadId: callerId,
        messageId: MessageId.make("message:start-caller"),
        text: "Launch a thread",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const caller = yield* turnStarted(0);
      const toolkit = yield* ProjectToolkit;
      yield* toolkit
        .handle("t3_thread_launch", {
          title: "Child",
          message: "Long work",
          notifyOnCompletion: true,
        })
        .pipe(Stream.unwrap, Stream.runDrain);
      yield* turnStarted(1);
      yield* completeTurn(caller);
      yield* (yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService)
        .prepareForShutdown;
    }).pipe(Effect.provide(makeServer(false)));

    yield* Effect.gen(function* () {
      const resumed = yield* turnStarted(2);
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const child = yield* orchestrator.getThreadProjection(resumed.turn.threadId);
      expect(child.runs.at(-1)?.restartContinuationOfRunId).toBe(turns[1]!.turn.runId);
      yield* completeTurn(resumed);
      const woken = yield* seen(
        (event) =>
          event.type === "run.created" &&
          event.threadId === callerId &&
          event.payload.id !== turns[0]!.turn.runId,
      ).pipe(Effect.timeoutOption("3 seconds"), Effect.map(Option.flatten));
      expect(Option.isSome(woken), "the caller hears that the resumed run ended").toBe(true);
    }).pipe(Effect.provide(makeServer(true)));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
