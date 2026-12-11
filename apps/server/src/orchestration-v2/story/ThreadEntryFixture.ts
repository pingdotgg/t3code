import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EventId,
  MessageId,
  type ModelSelection,
  type OrchestrationV2StoredEvent,
  type ProjectId,
  ProviderInstanceId,
  type ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as CheckpointStore from "../../checkpointing/CheckpointStore.ts";
import * as GitWorkflow from "../../git/GitWorkflowService.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "../../project/ProjectCloneTracker.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../../project/ProjectSetupScriptRunner.ts";
import * as WorktreeSetupTracker from "../../project/WorktreeSetupTracker.ts";
import * as ProviderRegistryTestkit from "../../provider/testUtils/providerRegistryMock.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as TerminalManager from "../../terminal/Manager.ts";
import * as TextGeneration from "../../textGeneration/TextGeneration.ts";
import * as TaskFolders from "../../workspace/TaskFolders.ts";
import {
  ThreadWorktreeRestore,
  WorktreeRecreateError,
} from "../../workspace/restoreMissingWorktree.ts";
import * as CommandReceiptStore from "../CommandReceiptStore.ts";
import * as LegacyV1ThreadImporter from "../legacy/LegacyV1ThreadImporter.ts";
import * as ProjectionStore from "../ProjectionStore.ts";
import * as ProjectStore from "../ProjectStore.ts";
import * as ThreadLaunch from "../ThreadLaunchService.ts";
import * as ThreadManagement from "../ThreadManagementService.ts";
import * as ThreadTitleRegeneration from "../ThreadTitleRegenerationService.ts";
import { type ActionContext, action, type Step } from "./Step.ts";

/**
 * Lets a boundary hold its work until a story step opens a gate, and lets steps see that the
 * boundary got there and what it was asked.
 */
export interface Gates {
  readonly wait: (name: string) => Effect.Effect<void>;
  readonly reach: (name: string) => Effect.Effect<void>;
  readonly record: (name: string, value: string) => void;
}

export interface EntryProject {
  readonly id: ProjectId;
  readonly workspaceRoot: string;
  readonly title?: string;
}

type GitService = GitWorkflow.GitWorkflowService["Service"];
type TextGenerationService = TextGeneration.TextGeneration["Service"];

/** The launch's outside world: Git, setup scripts, text generation, and settings. */
export interface EntryBoundary {
  readonly projects: ReadonlyArray<EntryProject>;
  readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
  readonly git?: (gates: Gates) => Partial<GitService>;
  readonly setup?: (
    gates: Gates,
  ) => ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"]["runForThread"];
  readonly generateBranchName?: (gates: Gates) => TextGenerationService["generateBranchName"];
  /** Every thread's worktree is gone and cannot be recreated. */
  readonly unrestorableWorktrees?: boolean;
  readonly taskFolders?: Layer.Layer<TaskFolders.TaskFolders>;
}

export interface EntryWorld {
  readonly threads: ThreadManagement.ThreadManagementService["Service"];
  readonly launches: ThreadLaunch.ThreadLaunchService["Service"];
  readonly titles: ThreadTitleRegeneration.ThreadTitleRegenerationService["Service"];
  readonly tracker: WorktreeSetupTracker.WorktreeSetupTracker["Service"];
  readonly settings: ServerSettings.ServerSettingsService["Service"];
  readonly recorded: (name: string) => ReadonlyArray<string>;
}

type StepEffect<A = unknown> = Effect.Effect<A, { readonly message: string }, Scope.Scope>;

/** A value a background step produces, read back by a later step of the same story. */
export interface Background<A> {
  readonly fibers: WeakMap<EntryWorld, Fiber.Fiber<A, { readonly message: string }>>;
}

export const defaultModel: ModelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "test-model",
};

const makeGates = () => {
  const opened = new Map<string, Deferred.Deferred<void>>();
  const reached = new Map<string, Deferred.Deferred<void>>();
  const recorded = new Map<string, Array<string>>();
  const gate = (gates: Map<string, Deferred.Deferred<void>>, name: string) => {
    const existing = gates.get(name);
    if (existing !== undefined) return existing;
    const created = Deferred.makeUnsafe<void>();
    gates.set(name, created);
    return created;
  };
  const gates: Gates = {
    wait: (name) => Deferred.await(gate(opened, name)),
    reach: (name) => Deferred.succeed(gate(reached, name), undefined).pipe(Effect.asVoid),
    record: (name, value) => {
      recorded.set(name, [...(recorded.get(name) ?? []), value]);
    },
  };
  return {
    gates,
    open: (name: string) => Deferred.succeed(gate(opened, name), undefined).pipe(Effect.asVoid),
    reached: (name: string) => Deferred.await(gate(reached, name)),
    recorded: (name: string): ReadonlyArray<string> => recorded.get(name) ?? [],
  };
};

const layerLegacyImporterNone = Layer.mock(LegacyV1ThreadImporter.LegacyV1ThreadImporter)({
  ensureTranscript: () => Effect.succeed({ importedThreadCount: 0, importedMessageCount: 0 }),
});

const layerWorktreeRestore = (unrestorable: boolean) =>
  Layer.mock(ThreadWorktreeRestore)({
    restore: (thread) =>
      unrestorable && thread.worktreePath !== null
        ? Effect.fail(
            new WorktreeRecreateError({
              worktreePath: thread.worktreePath,
              branch: thread.branch ?? "",
              cause: new Error("branch_checked_out_in_worktree"),
            }),
          )
        : Effect.void,
    restoreLeased: () => Effect.void,
    markSetupPending: () => Effect.void,
    pendingSetup: () => Effect.undefined,
    setupDone: () => Effect.void,
    runSetupOnce: (_worktreePath, setup) => setup,
  });

const projectRecord = (project: EntryProject, at: string) => ({
  id: project.id,
  title: project.title ?? "Project",
  workspaceRoot: project.workspaceRoot,
  repositoryIdentity: null,
  faviconPath: null,
  defaultModelSelection: defaultModel,
  defaultThreadEnvMode: null,
  scripts: [],
  trackedFolders: [],
  pinnedAt: null,
  archivedAt: null,
  createdAt: at,
  updatedAt: at,
  deletedAt: null,
});

const buildWorld = Effect.fn("ThreadEntry.buildWorld")(function* (
  boundary: EntryBoundary,
  ctx: ActionContext,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const worktreesRoot = yield* fileSystem
    .makeTempDirectoryScoped({ prefix: "story-worktrees-" })
    .pipe(Effect.orDie);
  const control = makeGates();
  const { gates } = control;
  const createdAt = "2026-06-20T00:00:00.000Z";
  const projects = boundary.projects.map((project) => projectRecord(project, createdAt));
  const projectById = (id: ProjectId) =>
    Option.fromNullishOr(projects.find((project) => project.id === id));

  const layerRuntime = Layer.succeedContext(ctx.runtime);
  const layerSettings = ServerSettings.layerTest(boundary.settings);
  const layerReceipts = CommandReceiptStore.layer.pipe(Layer.provide(layerRuntime));
  const layerThreads = ThreadManagement.layerWithLegacyImporter.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerRuntime,
        layerSettings,
        layerReceipts,
        layerLegacyImporterNone,
        layerWorktreeRestore(boundary.unrestorableWorktrees === true),
      ),
    ),
  );
  const git = boundary.git?.(gates) ?? {};
  const layerBoundary = Layer.mergeAll(
    layerSettings,
    ProviderRegistryTestkit.layer(),
    Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({ get: () => Effect.succeed(null) }),
    Layer.mock(TerminalManager.TerminalManager)({ close: () => Effect.void }),
    Layer.mock(CheckpointStore.CheckpointStore)({
      isGitRepository: () => Effect.succeed(true),
    }),
    Layer.mock(ProjectService.ProjectService)({
      getById: (id) => Effect.succeed(projectById(id)),
      getByWorkspaceRoot: (root) =>
        Effect.succeed(
          Option.fromNullishOr(projects.find((project) => project.workspaceRoot === root)),
        ),
    }),
    Layer.mock(GitWorkflow.GitWorkflowService)({
      repositoryRoot: (cwd) => Effect.succeed(cwd),
      hasRefNamed: () => Effect.succeed(false),
      // Turn start refuses a workspace folder that does not exist, so worktrees are real folders.
      createWorktree: (input) => {
        const refName = input.newRefName ?? input.refName;
        const path = `${worktreesRoot}/${refName.replaceAll("/", "-")}`;
        return Effect.sync(() => gates.record("createWorktree", refName)).pipe(
          Effect.andThen(fileSystem.makeDirectory(path, { recursive: true })),
          Effect.orDie,
          Effect.as({ worktree: { path, refName, headSha: "abc" } }),
        );
      },
      renameBranch: (input) =>
        Effect.sync(() => gates.record("renameBranch", input.newBranch)).pipe(
          Effect.as({ branch: input.newBranch }),
        ),
      fetchWorktreeBaseCommit: () =>
        Effect.succeed({ commitSha: "remote-main-sha", remoteRefName: "origin/main" }),
      hasCommit: () => Effect.succeed(false),
      currentBranch: () => Effect.succeed(null),
      resolveWorktreeBaseRemote: () => Effect.succeed({ remoteName: "origin", branchName: "main" }),
      resolvePrimaryRemoteName: () => Effect.succeed("origin"),
      resolveDefaultBranchName: () => Effect.succeed("main"),
      remoteExists: () => Effect.succeed(true),
      remoteBranchExists: () => Effect.succeed(true),
      listLocalBranchNames: () => Effect.succeed([]),
      removeWorktree: (input) => Effect.sync(() => gates.record("removeWorktree", input.path)),
      deleteLocalBranch: (input) =>
        Effect.sync(() => gates.record("deleteLocalBranch", input.refName)),
      ...git,
    }),
    Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
      runForThread: (input) =>
        Effect.sync(() => gates.record("setup", input.worktreePath)).pipe(
          Effect.andThen(
            boundary.setup?.(gates)(input) ?? Effect.succeed({ status: "no-script" as const }),
          ),
        ),
    }),
    Layer.mock(TextGeneration.TextGeneration)({
      generateThreadTitle: () => Effect.succeed({ title: "Generated title" }),
      // The real text generation enforces the launch's response timeout.
      generateBranchName: (input) =>
        (
          boundary.generateBranchName?.(gates)(input) ??
          Effect.succeed({ branch: "generated-branch" })
        ).pipe(
          TextGenerationOperations.timeoutResponse({
            operation: "generateBranchName",
            responseTimeout: input.responseTimeout,
          }),
        ),
    }),
    boundary.taskFolders ??
      Layer.mock(TaskFolders.TaskFolders)({ plan: () => Effect.succeed(null) }),
    Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
      namedProjectsRoot: "/projects",
      isScratchProject: () => Effect.succeed(false),
      folderForThread: () => Effect.succeedNone,
    }),
  );
  const layerProjectStore = ProjectStore.layer.pipe(Layer.provide(layerRuntime));
  const layerLaunch = ThreadLaunch.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerBoundary,
        layerThreads,
        layerReceipts,
        layerRuntime,
        ProjectionStore.layer.pipe(
          Layer.provide(Layer.merge(layerRuntime, NodeCrypto.layerDigest)),
        ),
        NodeServices.layer,
        IdAllocator.layer,
      ),
    ),
  );
  const layerTitles = ThreadTitleRegeneration.layer.pipe(
    Layer.provide(
      Layer.mergeAll(layerThreads, layerProjectStore, layerBoundary, NodeServices.layer),
    ),
  );
  const built = yield* Layer.build(
    Layer.mergeAll(layerLaunch, layerThreads, layerTitles, layerBoundary, layerProjectStore),
  );
  const projectStore = Context.get(built, ProjectStore.ProjectStoreV2);
  for (const project of projects) {
    yield* projectStore
      .apply({
        sequence: 0,
        eventId: EventId.make(`created:${project.id}`),
        aggregateKind: "project",
        aggregateId: project.id,
        occurredAt: createdAt,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId: project.id,
          title: project.title ?? "Project",
          workspaceRoot: project.workspaceRoot,
          defaultModelSelection: null,
          scripts: [],
          createdAt,
          updatedAt: createdAt,
        },
      })
      .pipe(Effect.orDie);
  }
  const world: EntryWorld = {
    threads: Context.get(built, ThreadManagement.ThreadManagementService),
    launches: Context.get(built, ThreadLaunch.ThreadLaunchService),
    titles: Context.get(built, ThreadTitleRegeneration.ThreadTitleRegenerationService),
    tracker: Context.get(ctx.runtime, WorktreeSetupTracker.WorktreeSetupTracker),
    settings: Context.get(built, ServerSettings.ServerSettingsService),
    recorded: control.recorded,
  };
  return { world, control };
});

export interface LaunchSpec {
  readonly command: string;
  readonly thread: ThreadId;
  readonly projectId: ProjectId;
  readonly message?: string;
  readonly workspace?: ThreadLaunch.ThreadLaunchWorkspaceStrategy;
}

/** A launch request as the web client sends it; spread and override fields per story. */
export const launchInput = (spec: LaunchSpec): ThreadLaunch.ThreadLaunchInput => ({
  commandId: CommandId.make(spec.command),
  threadId: spec.thread,
  projectId: spec.projectId,
  title: "New thread",
  modelSelection: defaultModel,
  runtimeMode: "full-access",
  interactionMode: "default",
  workspaceStrategy: spec.workspace ?? { type: "root" },
  ...(spec.message === undefined
    ? {}
    : {
        initialMessage: {
          messageId: MessageId.make(`${spec.command}:message`),
          text: spec.message,
          attachments: [],
        },
      }),
  createdBy: "user",
  creationSource: "web",
});

/** Whether `stored` is preparation handing the run to the provider, or failing it. */
export const preparationEnded = (stored: OrchestrationV2StoredEvent) =>
  stored.event.type === "run.updated" &&
  (stored.commandId?.endsWith(":release") === true || stored.event.payload.status === "failed");

/**
 * Builds ThreadManagement and ThreadLaunch over a story's server, with `boundary` standing in
 * for Git, setup scripts, and text generation. Each story run gets its own world.
 */
export const make = (boundary: EntryBoundary) => {
  const worlds = new WeakMap<
    ActionContext["orchestrator"],
    Effect.Effect<{
      readonly world: EntryWorld;
      readonly control: ReturnType<typeof makeGates>;
    }>
  >();
  const worldOf = (ctx: ActionContext) =>
    Effect.suspend(() => {
      const existing = worlds.get(ctx.orchestrator);
      if (existing !== undefined) return existing;
      return buildWorld(boundary, ctx).pipe(
        Effect.provide(NodeServices.layer),
        Effect.tap((built) =>
          Effect.sync(() => worlds.set(ctx.orchestrator, Effect.succeed(built))),
        ),
      );
    });

  const step = (label: string, run: (world: EntryWorld) => StepEffect): Step =>
    action(label, (ctx) => worldOf(ctx).pipe(Effect.flatMap(({ world }) => run(world))));

  return {
    step,
    /** Runs `run` in the background; `join` reads its result in a later step. */
    start: <A>(
      handle: Background<A>,
      label: string,
      run: (world: EntryWorld) => StepEffect<A>,
    ): Step =>
      step(label, (world) =>
        run(world).pipe(
          Effect.forkScoped,
          Effect.tap((fiber) => Effect.sync(() => handle.fibers.set(world, fiber))),
        ),
      ),
    join: <A>(handle: Background<A>, label: string, check: (value: A) => void): Step =>
      step(label, (world) => {
        const fiber = handle.fibers.get(world);
        return fiber === undefined
          ? Effect.fail({ message: `${label}: nothing was started` })
          : Fiber.join(fiber).pipe(Effect.map(check));
      }),
    /** Waits until a stored event of `threadId` matches, including one already stored. */
    awaitEvent: (
      threadId: ThreadId,
      label: string,
      matches: (stored: OrchestrationV2StoredEvent) => boolean,
    ): Step =>
      step(label, (world) =>
        world.threads
          .streamStoredEventsFrom({ threadId })
          .pipe(Stream.filter(matches), Stream.runHead),
      ),
    open: (gate: string): Step =>
      action(`open ${gate}`, (ctx) =>
        worldOf(ctx).pipe(Effect.flatMap(({ control }) => control.open(gate))),
      ),
    reached: (gate: string): Step =>
      action(`reached ${gate}`, (ctx) =>
        worldOf(ctx).pipe(Effect.flatMap(({ control }) => control.reached(gate))),
      ),
  };
};

export const background = <A>(): Background<A> => ({ fibers: new WeakMap() });

/** The run at `index` in `threadId`'s run list. */
export const runOf = (world: EntryWorld, threadId: ThreadId, index: number) =>
  world.threads.getThreadProjection(threadId).pipe(
    Effect.flatMap(({ runs }) => {
      const run = runs.at(index);
      return run === undefined
        ? Effect.fail({ message: `${threadId} has no run at ${index}` })
        : Effect.succeed(run);
    }),
  );

/** The error `effect` fails with; the step fails if it succeeds instead. */
export const failureOf = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.matchEffect({
      onSuccess: () => Effect.fail({ message: "expected a failure, but it succeeded" }),
      onFailure: (error) => Effect.succeed(error),
    }),
  );
