// oxlint-disable effecttsgo/node-builtin-import -- a directory junction needs no privilege on Windows.
import * as NodeFSP from "node:fs/promises";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import { expect, it } from "@effect/vitest";
import {
  type BotAsker,
  BotId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ProviderDriverKind,
  RunId,
  type ServerProvider,
  type Project as ProjectRecord,
  type ModelSelection,
  type ProjectScript,
  type RuntimeMode,
  type OrchestrationV2ThreadShell,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as BotThreads from "../../../bots/BotThreads.ts";
import * as DocumentText from "../../../provider/DocumentText.ts";
import { OrchestratorRuntimeModeAboveCeilingError } from "../../../orchestration-v2/Orchestrator.ts";
import * as ThreadImportService from "../../../orchestration-v2/ThreadImportService.ts";
import * as ThreadLaunch from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ServerConfig from "../../../config.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as ProjectCloneTracker from "../../../project/ProjectCloneTracker.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as HandoffImport from "../../../peer/handoff/HandoffImport.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as SourceControlRepositoryService from "../../../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../../vcs/VcsProcess.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as ProjectHandlers from "./handlers.ts";
import { ProjectToolkit } from "./tools.ts";

const clientLaunchHarness = (input: {
  readonly runtimeModeCeiling: RuntimeMode;
  readonly linked?: boolean;
  readonly defaultRuntimeMode?: RuntimeMode;
  readonly newWorktreesStartFromOrigin?: boolean;
  readonly defaultThreadEnvMode?: "local" | "worktree";
  readonly fallbackModel?: ModelSelection;
  readonly providers?: readonly ServerProvider[];
  /** Where Settings saves a project's model; the legacy project field stays null. */
  readonly overrideModel?: ModelSelection;
  readonly overrideScripts?: readonly ProjectScript[];
  readonly defaultAutoPull?: boolean;
  readonly launched: Array<ThreadLaunch.ThreadLaunchInput>;
  readonly workspaceRoot?: string;
  readonly checkWorktreeBase?: ThreadLaunch.ThreadLaunchService["Service"]["checkWorktreeBase"];
  readonly hostedAppUrl?: string;
  /** The orchestrator refuses the new thread's mode, as under a managed ceiling. */
  readonly refusedByCeiling?: true;
  /** A thread making the call, instead of a client. */
  readonly callerThread?: OrchestrationV2ThreadShell;
}) => {
  const projectId = ProjectId.make("project:client-target");
  const modelSelection = {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "claude-opus",
  };
  // The project's own default model, which a test can clear between launches.
  const projectDefaults: { model: ModelSelection | null } = {
    model: input.overrideModel === undefined ? modelSelection : null,
  };
  const layerDependencies = Layer.mergeAll(
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed(input.providers ?? []),
      refreshWorkspaceSnapshot: () => Effect.succeed(input.providers ?? []),
    }),
    ServerSettings.layerTest({
      fallbackModelSelection: input.fallbackModel ?? null,
      ...(input.defaultAutoPull === undefined ? {} : { defaultAutoPull: input.defaultAutoPull }),
      ...(input.defaultRuntimeMode === undefined
        ? {}
        : { defaultRuntimeMode: input.defaultRuntimeMode }),
      ...(input.newWorktreesStartFromOrigin === undefined
        ? {}
        : { newWorktreesStartFromOrigin: input.newWorktreesStartFromOrigin }),
      ...(input.defaultThreadEnvMode === undefined
        ? {}
        : { defaultThreadEnvMode: input.defaultThreadEnvMode }),
      ...(input.overrideModel === undefined
        ? {}
        : {
            projectSettingsFolded: true,
            projectSettingsOverrides: {
              [projectId]: {
                defaultModelSelection: input.overrideModel,
                ...(input.overrideScripts === undefined
                  ? {}
                  : { defaultProjectScripts: input.overrideScripts }),
              },
            },
          }),
    }),
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("environment"),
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
      capabilities: new Set(["orchestration" as const]),
    }),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      // A thread exists once a launch started it.
      getThreadShell: (threadId) => {
        if (threadId === input.callerThread?.id) return Effect.succeed(input.callerThread);
        const launch = input.launched.find((candidate) => candidate.threadId === threadId);
        return Effect.succeed(
          launch === undefined
            ? null
            : ({
                id: launch.threadId,
                projectId: launch.projectId,
                modelSelection: launch.modelSelection,
                deletedAt: null,
              } as unknown as OrchestrationV2ThreadShell),
        );
      },
    }),
    Layer.mock(ThreadLaunch.ThreadLaunchService)({
      checkWorktreeBase: input.checkWorktreeBase ?? (() => Effect.void),
      launch: (launch) => {
        input.launched.push(launch);
        if (input.refusedByCeiling) {
          return Effect.fail(
            new ThreadLaunch.ThreadLaunchError({
              operation: "create-thread",
              commandId: launch.commandId,
              projectId: launch.projectId,
              cause: new OrchestratorRuntimeModeAboveCeilingError({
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
    Layer.mock(Project.ProjectService)({
      getById: (id) =>
        Effect.succeed(
          id === projectId
            ? Option.some({
                id,
                workspaceRoot: input.workspaceRoot ?? "/projects/client-target",
                defaultModelSelection: projectDefaults.model,
              } as unknown as ProjectRecord)
            : Option.none(),
        ),
      workspaceScanDirectory: Effect.succeed,
    }),
    Layer.mock(PeerForwarding.PeerForwarding)({}),
    Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
      namedProjectsRoot: "/projects",
      isScratchProject: () => Effect.succeed(false),
    }),
    DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer)),
  ).pipe(
    Layer.provideMerge(GitVcsDriver.layer),
    Layer.provideMerge(VcsProcess.layer),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-client-launch-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return { projectId, modelSelection, projectDefaults, dependencies: layerDependencies };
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
        const { projectId, modelSelection, dependencies } = clientLaunchHarness({
          runtimeModeCeiling,
          defaultRuntimeMode,
          launched,
          ...(overrideModel === undefined ? {} : { overrideModel }),
          ...(hostedAppUrl === undefined ? {} : { hostedAppUrl }),
          ...(refusedByCeiling === undefined ? {} : { refusedByCeiling }),
        });
        const toolkit = yield* ProjectToolkit.pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
              Layer.provide(dependencies),
            ),
          ),
        );
        const result = yield* toolkit
          .handle("t3_thread_launch", targeted === false ? input : { ...input, projectId })
          .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
        return { result: result.at(-1)?.result, launched, projectId, modelSelection };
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
  Effect.gen(function* () {
    // Pi offers no Auto; a mode a provider lacks would run as Supervised.
    const pi = ProviderInstanceId.make("pi");
    const launchPi = Effect.fn("test.launchPi")(function* (runtimeMode?: RuntimeMode) {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, dependencies } = clientLaunchHarness({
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
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      const result = yield* toolkit
        .handle("t3_thread_launch", {
          projectId,
          title: "Fix",
          modelSelection: { instanceId: pi, model: "pi-model" },
          ...(runtimeMode === undefined ? {} : { runtimeMode }),
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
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
);

it.effect("a worker launched by a thread starts with that thread's tool overrides", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const toolOverrides = { mcpServers: { github: true }, skills: { "grill-me": false } };
    const { projectId, modelSelection, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      launched,
      callerThread: {
        id: ThreadId.make("thread:bot"),
        projectId: ProjectId.make("project:client-target"),
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus",
        },
        runtimeMode: "full-access",
        interactionMode: "default",
        toolOverrides,
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        activeRunId: "run:bot",
        archivedAt: null,
        deletedAt: null,
      } as unknown as OrchestrationV2ThreadShell,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    yield* toolkit
      .handle("t3_thread_launch", { projectId, title: "Worker", modelSelection })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    expect(launched[0]?.toolOverrides).toEqual(toolOverrides);
  }),
);

it.effect("a launch with a model its provider does not advertise creates no thread", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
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
          : { slug: "gpt-5.4", name: "GPT", isCustom: false, capabilities: null },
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
                  { slug: "gpt-5.4", name: "GPT", isCustom: false, capabilities: null },
                  { slug: "folder-local", name: "Local", isCustom: false, capabilities: null },
                ],
              },
            ]
          : [],
    }));
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
      providers,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launchWith = (instanceId: string, model: string) =>
      toolkit
        .handle("t3_thread_launch", {
          title: "Fix",
          projectId,
          modelSelection: { instanceId: ProviderInstanceId.make(instanceId), model },
        })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((result) => result.at(-1)?.result),
          Effect.provide(dependencies),
        );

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
      modelSelection: { instanceId: "codex", model: "folder-local" },
    });
    expect(launched).toHaveLength(2);
  }),
);

it.effect("only a full-access client may pick the agent's own mode at launch", () =>
  Effect.gen(function* () {
    const agent = ProviderInstanceId.make("acp-agent");
    const launchAs = (runtimeModeCeiling: "approval-required" | "full-access") =>
      Effect.gen(function* () {
        const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
        const { projectId, dependencies } = clientLaunchHarness({
          runtimeModeCeiling,
          launched,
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
                    ],
                  },
                },
              ],
              slashCommands: [],
              skills: [],
            },
          ],
        });
        const toolkit = yield* ProjectToolkit.pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
              Layer.provide(dependencies),
            ),
          ),
        );
        const result = yield* toolkit
          .handle("t3_thread_launch", {
            projectId,
            title: "Fix",
            message: "Fix the bug",
            modelSelection: {
              instanceId: agent,
              model: "default",
              options: [{ id: "_t3/session-mode", value: "yolo" }],
            },
          })
          .pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((collected) => collected.at(-1)?.result),
            Effect.provide(dependencies),
          );
        return { result, launched };
      });

    const supervised = yield* launchAs("approval-required");
    expect(supervised.result).toMatchObject({ code: "runtime_mode_escalation_denied" });
    expect(supervised.launched).toHaveLength(0);

    const fullAccess = yield* launchAs("full-access");
    expect(fullAccess.launched.map((launch) => launch.modelSelection.options)).toEqual([
      [{ id: "_t3/session-mode", value: "yolo" }],
    ]);
  }),
);

it.effect("a launch retried with the same clientRequestId replays the first one", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launch = (clientRequestId: string | undefined) =>
      toolkit
        .handle("t3_thread_launch", {
          title: "Fix",
          projectId,
          message: "Fix the bug",
          ...(clientRequestId === undefined ? {} : { clientRequestId }),
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    yield* launch("fix-1");
    yield* launch("fix-1");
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
  }),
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
    const { projectId, modelSelection, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
      workspaceRoot: repo,
      linked: true,
    });
    const git = yield* GitVcsDriver.GitVcsDriver.pipe(Effect.provide(dependencies));
    for (const args of [
      ["init", "-b", "main"],
      ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
      ["worktree", "add", "-b", "feature", worktree],
    ]) {
      yield* git.execute({ operation: "test.setupRepo", cwd: repo, args });
    }
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launchInto = (worktreePath: string, clientRequestId?: string) =>
      toolkit
        .handle("t3_thread_launch", {
          title: "Fix",
          projectId,
          ...(clientRequestId === undefined ? {} : { clientRequestId }),
          workspaceStrategy: { type: "existing_worktree", worktreePath },
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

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

    const imports = Layer.mock(ThreadImportService.ThreadImportService)({
      importThread: (input) => {
        expect(input.worktreePath).toBe(worktree);
        return Effect.succeed({
          threadId: ThreadId.make("thread:import:test"),
          projectId,
          created: true,
          runId: null,
        });
      },
    });
    const imported = yield* toolkit
      .handle("t3_thread_import", {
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
      })
      .pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.provide(
          Layer.mergeAll(dependencies, imports, Layer.mock(HandoffImport.HandoffImport)({})),
        ),
      );
    expect(imported.at(-1)?.result).toMatchObject({ projectId, created: true });

    yield* fileSystem.remove(worktree, { recursive: true });
    yield* fileSystem.makeDirectory(worktree);
    expect((yield* launchInto(worktree)).at(-1)?.result).toMatchObject({
      code: "invalid_request",
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a launch into a new worktree creates nothing when its base ref has no commit", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, dependencies } = clientLaunchHarness({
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
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launchFrom = (baseRef: string, branch?: string) =>
      toolkit
        .handle("t3_thread_launch", {
          title: "Fix",
          projectId,
          workspaceStrategy: {
            type: "worktree",
            baseRef,
            ...(branch === undefined ? {} : { branch }),
            startFromOrigin: false,
          },
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    const refused = (yield* launchFrom("t3/renamed")).at(-1)?.result;
    expect(refused).toMatchObject({ code: "invalid_request" });
    expect((refused as { message: string }).message).toContain(
      'Base ref "t3/renamed" does not resolve to a commit in project "Client target" (/projects/client-target). No thread was created. Pass a branch, tag, or commit that exists there',
    );
    expect((yield* launchFrom("main", "feature/taken")).at(-1)?.result).toMatchObject({
      code: "invalid_request",
      message:
        'Branch "feature/taken" already exists in project "Client target". No thread was created. Pass a branch name that does not exist yet, or omit branch to get a generated name.',
    });
    expect(launched).toHaveLength(0);

    expect((yield* launchFrom("main")).at(-1)?.result).toMatchObject({ projectId });
    expect(launched).toHaveLength(1);
  }),
);

it.effect("a launch that omits its workspace follows the new-threads-in-a-worktree default", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    for (const source of ["setting", "t3.json"] as const) {
      const repo = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-env-mode-" });
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, dependencies } = clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        workspaceRoot: repo,
        ...(source === "setting" ? { defaultThreadEnvMode: "worktree" as const } : {}),
      });
      const git = yield* GitVcsDriver.GitVcsDriver.pipe(Effect.provide(dependencies));
      for (const args of [
        ["init", "-b", "main"],
        ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
      ]) {
        yield* git.execute({ operation: "test.setupRepo", cwd: repo, args });
      }
      if (source === "t3.json")
        yield* fileSystem.writeFileString(
          `${repo}/t3.json`,
          JSON.stringify({ defaultThreadEnvMode: "worktree" }),
        );
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      for (const workspaceStrategy of [undefined, { type: "root" as const }]) {
        yield* toolkit
          .handle("t3_thread_launch", {
            title: "Fix",
            projectId,
            ...(workspaceStrategy === undefined ? {} : { workspaceStrategy }),
          })
          .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
      }

      expect(
        launched.map((launch) => launch.workspaceStrategy.type),
        source,
      ).toEqual(["worktree", "root"]);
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
      const { projectId, dependencies } = clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        workspaceRoot: repo,
        defaultThreadEnvMode: "worktree",
      });
      const git = yield* GitVcsDriver.GitVcsDriver.pipe(Effect.provide(dependencies));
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
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      const result = (yield* toolkit
        .handle("t3_thread_launch", { title: "Fix", projectId })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies))).at(-1)?.result;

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
  Effect.gen(function* () {
    const { modelSelection, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      launched: [],
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const result = yield* toolkit
      .handle("t3_thread_import", {
        source: {
          environmentId: EnvironmentId.make("elsewhere"),
          threadId: ThreadId.make("thread-there"),
          handoffId: "handoff-1",
        },
        projectId: ProjectId.make("project:client-target"),
        title: "Moved",
        modelSelection,
        messages: [],
      })
      .pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.provide(
          Layer.mergeAll(
            dependencies,
            Layer.mock(ThreadImportService.ThreadImportService)({}),
            Layer.mock(HandoffImport.HandoffImport)({}),
          ),
        ),
      );
    expect(result.at(-1)?.result).toMatchObject({ code: "capability_denied" });
  }),
);

it.effect("a client launches with the fallback for an exhausted default", () =>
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
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      launched,
      fallbackModel,
      providers,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const result = yield* toolkit
      .handle("t3_thread_launch", {
        projectId,
        title: "Fallback",
      })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
    expect(result.at(-1)?.result).toMatchObject({
      modelSelection: fallbackModel,
    });
    expect(launched[0]?.modelSelection).toEqual(fallbackModel);
  }),
);

const deletedProject = (id: ProjectId) => ({
  id,
  title: "client-target",
  workspaceRoot: "/projects/client-target",
  repositoryIdentity: null,
  faviconPath: null,
  defaultModelSelection: null,
  defaultThreadEnvMode: null,
  autoPull: false,
  projectIcon: null,
  scripts: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  deletedAt: "2026-01-01T00:00:00.000Z",
});

it.effect("an agent cannot delete the built-in scratch project, even with force", () =>
  Effect.gen(function* () {
    const deleted: Array<ProjectId> = [];
    const harness = clientLaunchHarness({ runtimeModeCeiling: "full-access", launched: [] });
    const dependencies = Layer.merge(
      harness.dependencies,
      Layer.mergeAll(
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/projects",
          isScratchProject: (projectId) => Effect.succeed(projectId === harness.projectId),
        }),
        Layer.mock(Project.ProjectService)({
          delete: (input) =>
            Effect.sync(() => {
              deleted.push(input.projectId);
              return deletedProject(input.projectId);
            }),
        }),
        Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({ discard: () => Effect.void }),
      ),
    );
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );

    const refused = yield* toolkit
      .handle("t3_project_delete", { projectId: harness.projectId, force: true })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    expect(deleted).toEqual([]);
    expect(refused.at(-1)?.result).toMatchObject({
      code: "invalid_request",
      message: expect.stringMatching(/scratch|no project/i),
    });
  }),
);

it.effect("a project read reports the automatic pull that Settings applies", () =>
  Effect.gen(function* () {
    const harness = clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      defaultAutoPull: true,
      launched: [],
    });
    const dependencies = Layer.merge(
      harness.dependencies,
      Layer.mock(Project.ProjectService)({
        // The record keeps its legacy `autoPull: false`; Settings decides whether pulls run.
        getById: (id) =>
          Effect.succeedSome({
            ...deletedProject(id),
            deletedAt: null,
          } as unknown as ProjectRecord),
      }),
    );
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );

    const result = yield* toolkit
      .handle("t3_project_read", { projectId: harness.projectId })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    expect(result.at(-1)?.result).toMatchObject({ id: harness.projectId, autoPull: true });
  }),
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
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: () => Effect.succeed(shell),
              getThreadRecords: () =>
                Effect.succeed({
                  runs: [{ id: activeRunId, providerInstanceId, userMessageId }],
                } as never),
            }),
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
            Layer.mock(Project.ProjectService)({
              listPage: () => Effect.succeed({ projects: [...allProjects], nextCursor: null }),
              getById: (id) =>
                Effect.succeed(Option.fromNullishOr(allProjects.find((p) => p.id === id))),
            }),
            Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({}),
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: "/projects",
            }),
            Layer.mock(ThreadImportService.ThreadImportService)({}),
            Layer.mock(ThreadLaunch.ThreadLaunchService)({}),
            Layer.mock(HandoffImport.HandoffImport)({}),
            Layer.mock(PeerForwarding.PeerForwarding)({}),
            Layer.mock(ProviderRegistry.ProviderRegistry)({}),
            Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({}),
            Layer.mock(GitVcsDriver.GitVcsDriver)({}),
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
              Layer.mock(ThreadManagement.ThreadManagementService)({
                getThreadShell: () => Effect.succeed(null),
              }),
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
              Layer.mock(Project.ProjectService)({
                getById: (id) =>
                  Effect.succeed(
                    id === options.project.id ? Option.some(options.project) : Option.none(),
                  ),
                workspaceScanDirectory: Effect.succeed,
              }),
              Layer.mock(PeerForwarding.PeerForwarding)({}),
              Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
                namedProjectsRoot: "/projects",
                isScratchProject: () => Effect.succeed(false),
              }),
              Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({}),
              Layer.mock(ThreadImportService.ThreadImportService)({}),
              Layer.mock(HandoffImport.HandoffImport)({}),
              Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({}),
              Layer.mock(GitVcsDriver.GitVcsDriver)({}),
              Layer.mock(DocumentText.DocumentText)({}),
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
