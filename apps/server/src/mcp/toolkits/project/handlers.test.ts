// oxlint-disable effecttsgo/node-builtin-import -- a directory junction needs no privilege on Windows.
import * as NodeFSP from "node:fs/promises";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  GitRefName,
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
import { PLACEMENT_INSTANCE_ID } from "@t3tools/contracts/placement";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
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
import * as RemoteDelegation from "../../../peer/RemoteDelegation.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as DocumentText from "../../../provider/DocumentText.ts";
import * as ProviderRegistryMock from "../../../provider/testUtils/providerRegistryMock.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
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
  readonly placementProfiles?: ServerSettings["placementProfiles"];
  /** Collects the tags set on launched threads. */
  readonly tagged?: Array<string>;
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
  readonly launchOnLeastBusy?: RemoteDelegation.RemoteDelegation["Service"]["launchOnLeastBusy"];
  readonly placeForClient?: RemoteDelegation.RemoteDelegation["Service"]["placeForClient"];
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
      ...(input.placementProfiles === undefined
        ? {}
        : { placementProfiles: input.placementProfiles }),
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
        dispatch: (command) => {
          if (command.type !== "thread.tag.set" || input.tagged === undefined)
            return real.dispatch(command);
          input.tagged.push(command.tag);
          return Effect.succeed({ sequence: 1, storedEvents: [] });
        },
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
        isSingleRepository: () => Effect.succeed(true),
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

  const layerWrappedDelegation = Layer.effect(
    RemoteDelegation.RemoteDelegation,
    Effect.map(RemoteDelegation.RemoteDelegation, (real) =>
      RemoteDelegation.RemoteDelegation.of({
        ...real,
        ...(input.launchOnLeastBusy === undefined
          ? {}
          : { launchOnLeastBusy: input.launchOnLeastBusy }),
        ...(input.placeForClient === undefined ? {} : { placeForClient: input.placeForClient }),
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
    layerWrappedDelegation,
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

it.effect("a thread an agent launches joins the agent's profile, unless it names a model", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("claudeAgent");
      const account = { instanceId, model: "claude-opus" };
      const callerThread = {
        ...liveThreadShell(ThreadId.make("thread:caller")),
        tags: ["placement:review"],
      };
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const tagged: Array<string> = [];
      const { projectId, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        launched,
        tagged,
        callerThread,
        placementProfiles: {
          review: { label: "Review", entries: [{ selection: account, enabled: true }] },
        },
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
            models: [{ slug: account.model, name: "Opus", isCustom: false, capabilities: null }],
            slashCommands: [],
            skills: [],
          },
        ],
      });
      const launch = (params: object = {}) =>
        call("t3_thread_launch", { title: "Fix", projectId, message: "Fix the bug", ...params });

      yield* launch();
      expect(launched.at(-1)?.modelSelection).toEqual(account);
      expect(tagged).toEqual(["placement:review"]);

      const pinned = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-pinned" };
      yield* launch({ modelSelection: pinned });
      expect(launched.at(-1)?.modelSelection).toEqual(pinned);
      yield* launch({ placementProfile: "" });
      expect(launched.at(-1)?.modelSelection).toEqual(callerThread.modelSelection);
      expect(launched).toHaveLength(3);
      expect(tagged).toEqual(["placement:review"]);

      // On the caller's own account it keeps the effort picked there, as a subagent does.
      const raised = { ...account, options: [{ id: "effort", value: "max" }] };
      callerThread.modelSelection = raised;
      yield* launch();
      expect(launched.at(-1)?.modelSelection).toEqual(raised);
    }),
  ),
);

it.effect("a client asks where Auto puts its thread, and Auto may move the one it starts", () =>
  Effect.gen(function* () {
    const there = {
      environmentId: EnvironmentId.make("box"),
      label: "box",
      projectId: ProjectId.make("project:box"),
    };
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const asked: Array<unknown> = [];
    const placeForClient: RemoteDelegation.RemoteDelegation["Service"]["placeForClient"] = (
      _scope,
      thread,
    ) => {
      asked.push(thread);
      return Effect.succeed(thread.message === "Auto is off" ? null : there);
    };
    const { projectId, modelSelection, call } = yield* clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      launched,
      placeForClient,
    });
    const place = (message: string) =>
      call("t3_thread_place", { projectId, message }).pipe(
        Effect.map((results) => results.at(-1)?.result),
      );
    expect(yield* place("Fix the flake")).toEqual({ ...there, modelSelection, autoPlaced: true });
    expect(asked).toEqual([{ projectId, message: "Fix the flake", runs: { modelSelection } }]);
    expect(yield* place("Auto is off")).toEqual({
      environmentId,
      projectId,
      modelSelection,
      autoPlaced: false,
    });

    const launch = (message: string, params: object) =>
      call("t3_thread_launch", { title: "Fix", projectId, message, ...params });
    yield* launch("Fix the flake", { autoPlaced: true });
    yield* launch("Fix the flake", {});
    yield* launch("Fix the iOS build", { autoPlaced: true });
    expect(launched.map((input) => input.autoPlaced)).toEqual([true, undefined, undefined]);

    // The default model can be a profile, which another machine knows by its id only.
    const account = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-opus" };
    const profiled = yield* clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      launched,
      overrideModel: { instanceId: PLACEMENT_INSTANCE_ID, model: "coding" },
      placementProfiles: {
        coding: { label: "Coding", entries: [{ selection: account, enabled: true }] },
      },
      placeForClient,
    });
    const placed = yield* profiled.call("t3_thread_place", { projectId, message: "Add a test" });
    expect(asked.at(-1)).toMatchObject({ runs: { placementProfile: "coding" } });
    expect(placed.at(-1)?.result).toEqual({
      ...there,
      placementProfile: "coding",
      autoPlaced: true,
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("an agent's thread goes where Auto puts it, unless only this machine will do", () =>
  Effect.gen(function* () {
    const box = EnvironmentId.make("box");
    const fileSystem = yield* FileSystem.FileSystem;
    const workspaceRoot = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-auto-launch-" });
    const callerThread = liveThreadShell(ThreadId.make("thread:caller"));
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const placed: Array<string> = [];
    const { projectId, built, call } = yield* clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      launched,
      workspaceRoot,
      callerThread,
      launchOnLeastBusy: (_scope, launch) => {
        placed.push(launch.message);
        if (launch.message !== "independent") return Effect.succeed("here" as const);
        return Effect.succeed({
          environmentId: box,
          threadId: ThreadId.make("thread:there"),
          projectId: launch.projectId,
          modelSelection: launch.modelSelection,
          runId: null,
          status: null,
        });
      },
    });
    const git = yield* GitVcsDriver.GitVcsDriver.pipe(Effect.provideContext(built));
    for (const args of [["init"], ["remote", "add", "origin", "git@github.com:me/app.git"]]) {
      yield* git.execute({ operation: "test.setupRepo", cwd: workspaceRoot, args });
    }
    const fromRemote = {
      type: "worktree",
      baseRef: GitRefName.make("origin/main"),
      startFromOrigin: true,
    } as const;
    const launch = (message: string, params: object = {}) =>
      call("t3_thread_launch", {
        title: "Fix",
        projectId,
        message,
        workspaceStrategy: fromRemote,
        ...params,
      }).pipe(Effect.map((results) => results.at(-1)?.result));

    expect(yield* launch("independent")).toMatchObject({
      environmentId: box,
      threadId: "thread:there",
    });
    expect(launched).toEqual([]);

    yield* launch("named here", { environmentId });
    yield* launch("local base", {
      workspaceStrategy: { ...fromRemote, startFromOrigin: false },
    });
    yield* launch("local commit", {
      workspaceStrategy: { ...fromRemote, baseRef: GitRefName.make("HEAD~1") },
    });
    yield* launch("project checkout", { workspaceStrategy: { type: "root" } });
    expect(launched.map((input) => input.initialMessage?.text)).toEqual([
      "named here",
      "local base",
      "local commit",
      "project checkout",
    ]);
    expect(placed).toEqual(["independent"]);
    expect(launched.filter((input) => input.autoPlaced)).toEqual([]);

    // Auto picked this machine, so it may pick another later, unless a move would do harm.
    yield* launch("best here");
    yield* launch("awaited here", { notifyOnCompletion: true });
    yield* launch("asked for data", { outputSchema: { type: "object" } });
    yield* launch("Fix the iOS build");
    expect(launched.slice(4).map((input) => input.autoPlaced)).toEqual([
      true,
      undefined,
      undefined,
      undefined,
    ]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
