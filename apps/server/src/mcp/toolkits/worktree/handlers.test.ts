// `t3_worktree_handoff` through its real access declaration, the real WorktreeMcpService,
// the real TaskFolders, real ProjectService, and real ThreadManagement over real Git.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { WorktreeMcpHandoffResult } from "@t3tools/contracts/worktreeMcp";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as BackgroundPolicy from "../../../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../../../background/HostPowerMonitor.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import type * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ManagedPolicy from "../../../policy/ManagedPolicy.ts";
import * as ProjectSetupScriptRunner from "../../../project/ProjectSetupScriptRunner.ts";
import * as ThreadWorktreePromotionService from "../../../project/ThreadWorktreePromotionService.ts";
import * as DesktopTelemetryReceiver from "../../../resourceTelemetry/DesktopTelemetryReceiver.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as VcsStatusBroadcaster from "../../../vcs/VcsStatusBroadcaster.ts";
import * as LayoutCommandApprovals from "../../../workspace/LayoutCommandApprovals.ts";
import * as TaskFolders from "../../../workspace/TaskFolders.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as WorktreeMcpService from "../../WorktreeMcpService.ts";
import * as WorktreeHandlers from "./handlers.ts";
import { WorktreeToolkit } from "./tools.ts";

const projectId = ProjectId.make("project:task-folders");
const threadId = ThreadId.make("thread:handoff");
const runId = RunId.make("run:handoff");
const environmentId = EnvironmentId.make("environment:handoff");

interface Modes {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
}

const belowFullAccess: ReadonlyArray<Modes> = [
  { runtimeMode: "auto", interactionMode: "default" },
  { runtimeMode: "full-access", interactionMode: "plan" },
];

type HandoffServices =
  | McpInvocationContext.McpInvocationContext
  | ThreadManagementService.ThreadManagementService
  | ThreadWorktreePromotionService.ThreadWorktreePromotionService
  | WorktreeMcpService.WorktreeMcpService
  | TaskFolders.TaskFolders
  | FileSystem.FileSystem
  | Path.Path;

/**
 * A project folder that is one repository, and the handoff tool as a live thread in `modes`
 * calls it. `layout` writes a `worktreeLayout` whose create command leaves a marker file.
 */
const handoffFrom = <A, E>(
  modes: Modes,
  test: (context: {
    readonly handoff: Effect.Effect<
      WorktreeMcpHandoffResult & { readonly message?: string },
      never,
      HandoffServices
    >;
    readonly writeLayout: Effect.Effect<void>;
    readonly approveLayout: Effect.Effect<void, never, HandoffServices>;
    readonly layoutRan: Effect.Effect<boolean>;
    readonly projectRoot: string;
    readonly setupScriptRuns: ReadonlyArray<string>;
  }) => Effect.Effect<A, E, HandoffServices>,
  managedPolicy?: ManagedPolicySummary,
  options?: { readonly plainFolderRepositories?: number; readonly idle?: boolean },
) => {
  const scope: McpInvocationContext.McpInvocationScope = {
    environmentId,
    requestNamespace: "provider-session:handoff",
    thread: {
      threadId,
      providerSessionId: "provider-session:handoff",
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
    client: undefined,
    capabilities: new Set(["orchestration", "worktree", "pull-requests", "issues"]),
    issuedAt: 0,
  };
  const setupScriptRuns: Array<string> = [];
  const approvedRef = Ref.makeUnsafe(false);
  const policyDocument =
    managedPolicy === undefined
      ? undefined
      : {
          schemaVersion: 1 as const,
          organization: managedPolicy.organization,
          ...(managedPolicy.limits === undefined ? {} : { limits: managedPolicy.limits }),
        };

  const layerSupport = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-handoff-",
    name: "worktree-handoff",
    environmentDescriptor: {
      environmentId,
      label: "Test",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.0",
      capabilities: { repositoryIdentity: false },
    },
    ...(policyDocument === undefined ? {} : { managedPolicy: policyDocument }),
  });
  const layerApprovals = Layer.effect(
    LayoutCommandApprovals.LayoutCommandApprovals,
    Effect.map(LayoutCommandApprovals.LayoutCommandApprovals, (real) =>
      LayoutCommandApprovals.LayoutCommandApprovals.of({
        isApproved: (input) =>
          Ref.get(approvedRef).pipe(
            Effect.flatMap((isSet) => (isSet ? Effect.succeed(true) : real.isApproved(input))),
          ),
      }),
    ),
  ).pipe(Layer.provide(layerSupport));
  const layerTaskFolders = Layer.merge(
    layerSupport,
    Layer.fresh(TaskFolders.layer).pipe(
      Layer.provide(layerApprovals),
      Layer.provide(ManagedPolicy.layerTest(policyDocument)),
      Layer.provide(layerSupport),
      Layer.provide(NodeServices.layer),
    ),
  );
  const layerWithSetupRecorder = Layer.mergeAll(
    layerTaskFolders,
    ...(managedPolicy === undefined ? [] : [ServerSettings.layerTest({}, managedPolicy)]),
    Layer.effect(
      ProjectSetupScriptRunner.ProjectSetupScriptRunner,
      Effect.map(ProjectSetupScriptRunner.ProjectSetupScriptRunner, (real) =>
        ProjectSetupScriptRunner.ProjectSetupScriptRunner.of({
          ...real,
          runForThread: (input) =>
            Effect.sync(() => {
              setupScriptRuns.push(input.worktreePath);
              return { status: "no-script" } as const;
            }),
        }),
      ),
    ).pipe(Layer.provide(layerTaskFolders)),
  );
  const layerVcsStatusBroadcaster = VcsStatusBroadcaster.layer.pipe(
    Layer.provide(
      BackgroundPolicy.layer.pipe(
        Layer.provide(HostPowerMonitor.layer),
        Layer.provide(DesktopTelemetryReceiver.layer),
      ),
    ),
    Layer.provide(layerWithSetupRecorder),
  );
  const layerWorktree = WorktreeMcpService.layer.pipe(
    Layer.provideMerge(ThreadWorktreePromotionService.layer),
    Layer.provideMerge(layerVcsStatusBroadcaster),
    Layer.provideMerge(layerWithSetupRecorder),
    Layer.provideMerge(Layer.succeed(McpInvocationContext.McpInvocationContext, scope)),
  );

  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const projectStore = yield* ProjectStore.ProjectStoreV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const tmp = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-handoff-" }),
    );
    const run = (cwd: string, ...args: ReadonlyArray<string>) =>
      driver.execute({ operation: "handoff-test", cwd, args });
    const project = path.join(tmp, "project");
    yield* fileSystem.makeDirectory(project, { recursive: true });
    if (options?.plainFolderRepositories !== undefined) {
      for (let index = 1; index <= options.plainFolderRepositories; index += 1) {
        const repo = path.join(project, `repo${index}`);
        yield* fileSystem.makeDirectory(repo, { recursive: true });
        yield* run(repo, "init", "-b", "main");
        yield* run(repo, "config", "user.email", "handoff@example.test");
        yield* run(repo, "config", "user.name", "Handoff");
        yield* run(repo, "commit", "--allow-empty", "-m", "initial");
      }
    } else {
      yield* run(project, "init", "-b", "main");
      yield* run(project, "config", "user.email", "handoff@example.test");
      yield* run(project, "config", "user.name", "Handoff");
      yield* fileSystem.writeFileString(path.join(project, "README.md"), "project\n");
      yield* run(project, "add", ".");
      yield* run(project, "commit", "-m", "initial");
    }

    yield* projectStore.apply({
      sequence: 1,
      eventId: EventId.make("seed:project:handoff"),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: "2026-06-21T00:00:00.000Z",
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: "Project",
        workspaceRoot: project,
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-06-21T00:00:00.000Z",
        updatedAt: "2026-06-21T00:00:00.000Z",
      },
    });
    const shell = { ...McpToolAccessTestkit.liveThreadShell(threadId, modes), projectId };
    const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
      {
        id: EventId.make("seed:thread:handoff"),
        type: "thread.created",
        threadId,
        occurredAt: DateTime.makeUnsafe(0),
        payload: McpToolAccessTestkit.idleThreadProjection(shell).thread,
      },
      {
        id: EventId.make("seed:run:handoff"),
        type: "run.created",
        threadId,
        runId,
        occurredAt: DateTime.makeUnsafe(0),
        payload: {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId: ProviderInstanceId.make("codex"),
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
          providerThreadId: null,
          userMessageId: MessageId.make("msg:handoff:1"),
          rootNodeId: null,
          activeAttemptId: null,
          status: options?.idle === true ? "completed" : "running",
          requestedAt: DateTime.makeUnsafe(0),
          startedAt: null,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      },
    ];
    yield* eventSink.write({ events });

    const marker = path.join(tmp, "ran");

    const toolkit = yield* WorktreeToolkit.pipe(
      Effect.provide(McpToolAccess.HandlersLayer.layer(WorktreeHandlers.layer)),
    );
    return yield* test({
      handoff: toolkit
        .handle("t3_worktree_handoff", { branch: "handed-off", startFromOrigin: false })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map(
            (results) =>
              results.at(-1)?.result as WorktreeMcpHandoffResult & { readonly message?: string },
          ),
          Effect.orDie,
        ),
      writeLayout: fileSystem
        .writeFileString(
          path.join(project, "t3.json"),
          JSON.stringify({
            worktreeLayout: {
              create: `touch "${marker}" && git worktree add -q -b "$T3_WORKTREE_BRANCH" "$T3_WORKTREE_PROJECT_PATH"`,
            },
          }),
        )
        .pipe(Effect.orDie),
      approveLayout: Ref.set(approvedRef, true),
      layoutRan: fileSystem.exists(marker).pipe(Effect.orDie),
      projectRoot: project,
      setupScriptRuns,
    });
  }).pipe(Effect.provide(layerWorktree), Effect.scoped);
};

it.live.each(belowFullAccess)(
  "t3_worktree_handoff from a $runtimeMode/$interactionMode thread leaves an approved layout command unrun",
  (modes) =>
    handoffFrom(modes, ({ handoff, writeLayout, approveLayout, layoutRan, setupScriptRuns }) =>
      Effect.gen(function* () {
        yield* writeLayout;
        yield* approveLayout;

        const result = yield* handoff;

        assert.include(result.message, "only have run from a thread in Full access");
        assert.isUndefined(result.worktreePath);
        assert.isFalse(yield* layoutRan);
        assert.deepEqual(setupScriptRuns, []);
      }),
    ),
);

it.live.each(belowFullAccess)(
  "t3_worktree_handoff from a $runtimeMode/$interactionMode thread leaves the setup script unrun",
  (modes) =>
    handoffFrom(modes, ({ handoff, setupScriptRuns }) =>
      Effect.gen(function* () {
        const result = yield* handoff;

        assert.isString(result.worktreePath);
        assert.deepEqual(result.setupScript, { status: "skipped" });
        assert.include(result.note, "Project setup scripts do not run");
        assert.deepEqual(setupScriptRuns, []);
      }),
    ),
);

it.live("t3_worktree_handoff from a Full access thread runs an approved layout command", () =>
  handoffFrom(
    { runtimeMode: "full-access", interactionMode: "default" },
    ({ handoff, writeLayout, approveLayout, layoutRan, setupScriptRuns }) =>
      Effect.gen(function* () {
        yield* writeLayout;
        yield* approveLayout;

        const result = yield* handoff;

        assert.isTrue(yield* layoutRan, JSON.stringify(result));
        assert.deepEqual(setupScriptRuns, [result.worktreePath]);
      }),
  ),
);

const fullAccess: Modes = { runtimeMode: "full-access", interactionMode: "default" };
const limitedToAuto: ManagedPolicySummary = {
  organization: "Example Corp",
  lockedSettings: [],
  limits: { maxRuntimeMode: "auto" },
};

it.live(
  "t3_worktree_handoff from a Full access thread above the administrator's limit leaves an approved layout command unrun",
  () =>
    handoffFrom(
      fullAccess,
      ({ handoff, writeLayout, approveLayout, layoutRan }) =>
        Effect.gen(function* () {
          yield* writeLayout;
          yield* approveLayout;

          const result = yield* handoff;

          assert.include(
            result.message,
            "only have run from a thread in Full access. Example Corp limits threads to Auto. Start the worktree thread yourself.",
          );
          assert.isFalse(yield* layoutRan);
        }),
      limitedToAuto,
    ),
);

it.live("t3_worktree_handoff neither runs nor approves a layout command nobody approved", () =>
  handoffFrom(
    { runtimeMode: "full-access", interactionMode: "default" },
    ({ handoff, writeLayout, layoutRan }) =>
      Effect.gen(function* () {
        yield* writeLayout;

        const result = yield* handoff;

        assert.include(result.message, "nobody has approved as it is written now");
        assert.isFalse(yield* layoutRan);
        const { commands } = yield* (yield* TaskFolders.TaskFolders).layoutCommands(projectId);
        assert.deepEqual(
          commands.map((command) => command.approved),
          [false],
        );
        // Asking again changes nothing: the request itself is never what approves.
        assert.include((yield* handoff).message, "nobody has approved as it is written now");
        assert.isFalse(yield* layoutRan);
      }),
  ),
);

it.live(
  "t3_worktree_handoff in a plain folder with more than 8 repositories checks out all of them",
  () =>
    handoffFrom(
      fullAccess,
      ({ handoff }) =>
        Effect.gen(function* () {
          const result = yield* handoff;

          const taskFolder = yield* (yield* TaskFolders.TaskFolders).find(result.worktreePath);
          assert.lengthOf(taskFolder?.repositories ?? [], 9);
        }),
      undefined,
      { plainFolderRepositories: 9 },
    ),
);

it.live(
  "user worktree promotion creates a clean worktree without moving dirty project root edits",
  () =>
    handoffFrom(
      { runtimeMode: "approval-required", interactionMode: "default" },
      ({ projectRoot, setupScriptRuns }) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const promotion = yield* ThreadWorktreePromotionService.ThreadWorktreePromotionService;
          const dirtyFile = path.join(projectRoot, "README.md");
          const untrackedFile = path.join(projectRoot, "dirty-note.txt");
          yield* fileSystem.writeFileString(dirtyFile, "dirty uncommitted root change\n");
          yield* fileSystem.writeFileString(untrackedFile, "untracked root file\n");

          const outcome = yield* promotion.promote({
            threadId,
            caller: { kind: "user" },
            startFromOrigin: false,
          });

          assert.match(outcome.branch, /^t3\/[0-9a-f]{8}$/);
          assert.equal(
            yield* fileSystem.readFileString(dirtyFile),
            "dirty uncommitted root change\n",
          );
          assert.isTrue(yield* fileSystem.exists(untrackedFile));
          assert.equal(
            yield* fileSystem.readFileString(path.join(outcome.worktreePath, "README.md")),
            "project\n",
          );
          assert.isFalse(
            yield* fileSystem.exists(path.join(outcome.worktreePath, "dirty-note.txt")),
          );
          assert.deepEqual(setupScriptRuns, [outcome.worktreePath]);
        }),
      undefined,
      { idle: true },
    ),
);

it.live("user worktree promotion rejects a base ref the tracked repositories do not have", () =>
  handoffFrom(
    fullAccess,
    () =>
      Effect.gen(function* () {
        const promotion = yield* ThreadWorktreePromotionService.ThreadWorktreePromotionService;
        const error = yield* promotion
          .promote({ threadId, caller: { kind: "user" }, baseRef: "release" })
          .pipe(Effect.flip);
        assert.equal(error.code, "invalid_request");
        assert.include(error.reason, "Base ref 'release' was not found in repo1, repo2");
      }),
    undefined,
    { idle: true, plainFolderRepositories: 2 },
  ),
);
