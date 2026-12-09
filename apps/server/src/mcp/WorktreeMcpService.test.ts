import { describe, expect, it, vi } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EnvironmentId,
  GitCommandError,
  type OrchestrationV2ThreadProjection,
  type Project,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  WorktreeMcpHandoffInput,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import {
  OrchestratorDispatchError,
  OrchestratorProjectionError,
} from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ThreadWorktreePromotionService from "../project/ThreadWorktreePromotionService.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import type * as McpInvocationContext from "./McpInvocationContext.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as WorktreeMcpService from "./WorktreeMcpService.ts";

const environmentId = EnvironmentId.make("environment-worktree-test");
const threadId = ThreadId.make("thread-worktree-test");
const projectId = ProjectId.make("project-worktree-test");
const workspaceRoot = "/repo/project";

const makeScope = (
  capabilities: ReadonlySet<McpInvocationContext.McpCapability>,
): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: "provider-session-worktree-test",
  thread: {
    threadId,
    providerSessionId: "provider-session-worktree-test",
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
  },
  client: undefined,
  capabilities,
  issuedAt: 1,
});

interface ThreadFixture {
  readonly linkOrigin?: OrchestrationV2ThreadProjection["thread"]["linkOrigin"];
  readonly branch?: string | null;
  readonly worktreePath?: string | null;
  readonly archivedAt?: string | null;
  readonly deletedAt?: string | null;
}

const makeProjection = (overrides: ThreadFixture = {}): OrchestrationV2ThreadProjection =>
  ({
    thread: {
      id: threadId,
      projectId,
      title: "Worktree test thread",
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      archivedAt: null,
      deletedAt: null,
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      handoff: null,
      ...overrides,
    },
    runs: [],
    runtimeRequests: [],
  }) as unknown as OrchestrationV2ThreadProjection;

const project: Project = {
  id: projectId,
  title: "Worktree test project",
  workspaceRoot,
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  deletedAt: null,
} as Project;

interface HarnessOptions {
  readonly git?: Partial<GitWorkflowService.GitWorkflowService["Service"]>;
  readonly thread?: ThreadFixture | null;
  readonly threadReadError?: "projection" | "dispatch";
  readonly capabilities?: ReadonlySet<McpInvocationContext.McpCapability>;
  readonly currentBranch?: string | null;
  readonly notARepo?: boolean;
  readonly newWorktreesStartFromOrigin?: boolean;
  readonly projectNewWorktreesStartFromOrigin?: boolean;
  readonly setupScript?:
    | "started"
    | "no-script"
    | "fails"
    | "dies"
    | ProjectSetupScriptRunner.ProjectSetupScriptRunnerResult;
  readonly taskPlan?: TaskFolders.TaskFolderPlan | null;
  readonly taskFolderCreate?: TaskFolders.TaskFolders["Service"]["create"];
  readonly hasCommit?: (input: { readonly cwd: string; readonly refName: string }) => boolean;
  readonly dispatchFails?: boolean;
  readonly dispatchDies?: boolean;
  readonly dispatchInterrupts?: boolean;
  readonly dispatchGate?: Effect.Effect<void>;
  readonly threadAttachedOnRecheck?: boolean;
  readonly threadArchivedOnRecheck?: boolean;
  readonly threadReadFailsOnRecheck?: boolean;
  readonly projectMissing?: boolean;
  readonly projectReadFails?: boolean;
  readonly existingBranchWorktreePath?: string | null;
  readonly createWorktreeFails?: boolean;
  readonly fetchWorktreeBaseFails?: boolean;
  readonly worktreeBaseMissing?: boolean;
  readonly removeWorktreeFails?: boolean;
  readonly deleteLocalBranchFails?: boolean;
  readonly createWorktreeGate?: Effect.Effect<void>;
  readonly existsFails?: boolean;
  readonly localBranches?: ReadonlyArray<string>;
  readonly workspaceMoveBlocker?: "unfinished-work" | "checkpoint-capture" | null;
}

const makeHarness = (options: HarnessOptions = {}) => {
  const thread = options.thread === undefined ? {} : options.thread;
  const scope = makeScope(options.capabilities ?? new Set(["preview", "worktree"]));
  const dispatch = vi.fn((_: unknown) =>
    (options.dispatchGate ?? Effect.void).pipe(
      Effect.andThen(
        options.dispatchInterrupts
          ? (Effect.failCause(Cause.interrupt()) as never)
          : options.dispatchDies
            ? Effect.die(new Error("dispatch defect"))
            : options.dispatchFails
              ? (Effect.fail("simulated dispatch failure") as never)
              : Effect.succeed({ sequence: 1, storedEvents: [] }),
      ),
    ),
  );
  const listLocalBranchNames = vi.fn((_: string) =>
    Effect.succeed(
      options.localBranches !== undefined
        ? [...options.localBranches]
        : options.existingBranchWorktreePath === undefined
          ? ["dev"]
          : ["dev", "feature/taken", "feature/taken-idle"],
    ),
  );
  const getWorkspaceMoveBlocker = vi.fn(() => Effect.succeed(options.workspaceMoveBlocker ?? null));
  const getThreadRecords = vi.fn((id: ThreadId) => {
    if (options.threadReadError === "dispatch") {
      return Effect.fail(
        new OrchestratorDispatchError({
          commandId: CommandId.make("command:test:read"),
          commandType: "thread.metadata.update",
        }),
      ) as never;
    }
    if (options.threadReadFailsOnRecheck === true && getThreadRecords.mock.calls.length > 1) {
      return Effect.fail(
        new OrchestratorDispatchError({
          commandId: CommandId.make("command:test:recheck"),
          commandType: "thread.metadata.update",
        }),
      ) as never;
    }
    if (
      options.threadAttachedOnRecheck === true &&
      getThreadRecords.mock.calls.length > 1 &&
      thread !== null
    ) {
      return Effect.succeed(
        makeProjection({ ...thread, worktreePath: "/worktrees/project/raced" }),
      );
    }
    if (
      options.threadArchivedOnRecheck === true &&
      getThreadRecords.mock.calls.length > 1 &&
      thread !== null
    ) {
      return Effect.succeed(makeProjection({ ...thread, archivedAt: "2026-01-02T00:00:00.000Z" }));
    }
    return id === threadId && thread !== null
      ? Effect.succeed(makeProjection(thread))
      : Effect.fail(new OrchestratorProjectionError({ threadId: id }));
  });
  const getById = vi.fn((id: ProjectId) =>
    options.projectReadFails
      ? (Effect.fail("simulated project read failure") as never)
      : Effect.succeed(
          id === projectId && options.projectMissing !== true
            ? Option.some(project)
            : Option.none(),
        ),
  );
  const removeWorktree = vi.fn((_: unknown) =>
    options.removeWorktreeFails
      ? (Effect.fail("simulated worktree removal failure") as never)
      : Effect.void,
  );
  const deleteLocalBranch = vi.fn((_: unknown) =>
    options.deleteLocalBranchFails
      ? (Effect.fail("simulated local branch deletion failure") as never)
      : Effect.void,
  );
  const fetchWorktreeBaseCommit = vi.fn((_: unknown) =>
    options.fetchWorktreeBaseFails
      ? (Effect.fail("simulated fetch failure") as never)
      : options.worktreeBaseMissing
        ? Effect.succeed(null)
        : Effect.succeed({ commitSha: "abc123", remoteRefName: "origin/dev" }),
  );
  const createWorktree = vi.fn(
    (input: { readonly newRefName?: string | undefined; readonly path: string | null }) =>
      options.createWorktreeFails
        ? (Effect.fail(
            new GitCommandError({
              operation: "GitVcsDriver.createWorktree",
              command: "git worktree add",
              cwd: workspaceRoot,
              reason: "ref_not_found",
              detail: "fatal: raw git stderr secret path /private/token",
            }),
          ) as never)
        : (options.createWorktreeGate ?? Effect.void).pipe(
            Effect.andThen(
              Effect.succeed({
                worktree: {
                  path: input.path ?? `/worktrees/project/${input.newRefName}`,
                  refName: input.newRefName ?? "detached",
                },
              }),
            ),
          ),
  );
  const hasCommit = vi.fn((input: { readonly cwd: string; readonly refName: string }) =>
    Effect.succeed(options.hasCommit ? options.hasCommit(input) : true),
  );
  const listRefs = vi.fn((input: { readonly cwd: string; readonly query?: string | undefined }) =>
    Effect.succeed({
      refs:
        options.existingBranchWorktreePath === undefined
          ? []
          : [
              {
                name: input.query ?? "",
                current: false,
                isDefault: false,
                worktreePath: options.existingBranchWorktreePath,
              },
            ],
      isRepo: true,
      hasPrimaryRemote: true,
      nextCursor: null,
      totalCount: options.existingBranchWorktreePath === undefined ? 0 : 1,
    }),
  );
  const localStatus = vi.fn((_: unknown) =>
    Effect.succeed({
      isRepo: options.notARepo !== true,
      hasPrimaryRemote: true,
      isDefaultRef: false,
      refName: options.currentBranch === undefined ? "dev" : options.currentBranch,
      hasWorkingTreeChanges: false,
      workingTree: { files: [], insertions: 0, deletions: 0 },
    }),
  );
  const refreshStatus = vi.fn((_: string) => Effect.die("refreshStatus stub"));
  const refreshAfterCheckout = vi.fn((_: string) => Effect.void);
  const runForThread = vi.fn((input: ProjectSetupScriptRunner.ProjectSetupScriptRunnerInput) => {
    if (typeof options.setupScript === "object" && options.setupScript !== null) {
      return Effect.succeed(options.setupScript);
    }
    switch (options.setupScript ?? "started") {
      case "no-script":
        return Effect.succeed({ status: "no-script" } as const);
      case "dies":
        return Effect.die(new Error("setup runner defect"));
      case "fails":
        return Effect.fail(
          new ProjectSetupScriptRunner.ProjectSetupScriptProjectNotFoundError({
            threadId,
            worktreePath: input.worktreePath,
          }),
        );
      default:
        return Effect.succeed({
          status: "started",
          async: true,
          scriptId: "setup",
          scriptName: "Setup",
          scriptCommand: "vp install",
          terminalId: "setup-terminal",
          cwd: input.worktreePath,
        } as const);
    }
  });
  const taskFolderCreate = vi.fn(
    (input: Parameters<TaskFolders.TaskFolders["Service"]["create"]>[0]) =>
      options.taskFolderCreate
        ? options.taskFolderCreate(input)
        : Effect.succeed({
            taskFolder: {
              root: `/worktrees/task/${input.branch}`,
              projectId,
              projectRoot: workspaceRoot,
              anchor: workspaceRoot,
              projectPath: `/worktrees/task/${input.branch}/project`,
              projectIsWorktree: input.plan.projectIsRepository,
              repositories: [],
            },
            branch: input.branch,
            laidOutByProject: false,
            repositoriesStartedFromOrigin: false,
            skippedRepositories: [],
          }),
  );

  const layer = WorktreeMcpService.layer.pipe(
    Layer.provideMerge(ThreadWorktreePromotionService.layer),
    Layer.provideMerge(WorktreeSetupTracker.layer),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          dispatch,
          getThreadRecords,
          getWorkspaceMoveBlocker,
        } satisfies Partial<ThreadManagementService.ThreadManagementService["Service"]>),
        Layer.mock(ProjectService.ProjectService)({
          getById,
        } satisfies Partial<ProjectService.ProjectService["Service"]>),
        ServerSettings.layerTest({
          newWorktreesStartFromOrigin: options.newWorktreesStartFromOrigin ?? false,
          ...(options.projectNewWorktreesStartFromOrigin === undefined
            ? {}
            : {
                projectSettingsOverrides: {
                  [projectId]: {
                    newWorktreesStartFromOrigin: options.projectNewWorktreesStartFromOrigin,
                  },
                },
              }),
        }),
        Layer.mock(GitWorkflowService.GitWorkflowService)({
          listRefs,
          listLocalBranchNames,
          localStatus,
          hasCommit,
          fetchWorktreeBaseCommit,
          createWorktree,
          removeWorktree,
          deleteLocalBranch,
          ...options.git,
        } satisfies Partial<GitWorkflowService.GitWorkflowService["Service"]>),
        Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
          runForThread,
        } satisfies Partial<ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"]>),
        Layer.mock(TaskFolders.TaskFolders)({
          plan: () => Effect.succeed(options.taskPlan ?? null),
          create: taskFolderCreate,
          find: () => Effect.succeed(null),
        }),
        Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({
          refreshStatus,
          refreshAfterCheckout,
        } satisfies Partial<VcsStatusBroadcaster.VcsStatusBroadcaster["Service"]>),
        NodeServices.layer,
        NodeCrypto.layer,
        options.existsFails
          ? FileSystem.layerNoop({
              exists: (path) =>
                Effect.fail(
                  PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "exists",
                    pathOrDescriptor: path,
                  }),
                ),
            })
          : Layer.empty,
      ),
    ),
  );

  return {
    layer,
    scope,
    listRefs,
    dispatch,
    refreshAfterCheckout,
    fetchWorktreeBaseCommit,
    createWorktree,
    removeWorktree,
    deleteLocalBranch,
    localStatus,
    runForThread,
    taskFolderCreate,
  };
};

const expectTypedFailure = (exit: Exit.Exit<unknown, unknown>, expected: object): void => {
  if (!Exit.isFailure(exit)) {
    expect.fail(`Expected a failure exit, got: ${JSON.stringify(exit)}`);
  }
  const reason = exit.cause.reasons[0];
  if (reason?._tag !== "Fail") {
    expect.fail(`Expected a typed Fail cause, got: ${reason?._tag ?? "no reason"}`);
  }
  expect(reason.error).toMatchObject(expected);
};

const runHandoff = (
  harness: ReturnType<typeof makeHarness>,
  input: Parameters<WorktreeMcpService.WorktreeMcpService["Service"]["handoff"]>[1],
) =>
  Effect.gen(function* () {
    const service = yield* WorktreeMcpService.WorktreeMcpService;
    return yield* service.handoff(harness.scope, input);
  }).pipe(Effect.provide(harness.layer));

const decodeHandoffInput = Schema.decodeUnknownEffect(WorktreeMcpHandoffInput);

describe("t3_worktree_handoff", () => {
  // regression: #22971 a separate send let the detach settle the run before its follow-up existed
  it.effect("commits the continuation with the thread binding", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const result = yield* runHandoff(harness, {
        branch: "feature/continue",
        continuationPrompt: "Keep going.",
      });
      expect(result.continuation).toEqual({ status: "scheduled", delivery: "queued" });
      expect(harness.dispatch).toHaveBeenCalledTimes(1);
      expect(harness.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "thread.metadata.update",
          worktreePath: "/worktrees/project/feature/continue",
          continuation: expect.objectContaining({ text: "Keep going." }),
        }),
      );
    });
  });

  it.effect("fails when the thread is already attached to a worktree", () => {
    const harness = makeHarness({
      thread: { branch: "feature/existing", worktreePath: "/worktrees/project/existing" },
    });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(runHandoff(harness, { branch: "feature/second" }));
      expectTypedFailure(exit, {
        _tag: "WorktreeMcpFailure",
        code: "already_in_worktree",
      });
      expect(harness.createWorktree).not.toHaveBeenCalled();
    });
  });

  it.effect("rejects an existing branch with an actionable error naming its checkout", () => {
    const harness = makeHarness({ existingBranchWorktreePath: "/elsewhere/checkout" });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(runHandoff(harness, { branch: "feature/taken" }));
      if (!Exit.isFailure(exit)) {
        return expect.fail("expected a failure exit");
      }
      const reason = exit.cause.reasons[0];
      expect(reason?._tag).toBe("Fail");
      const error = (reason as { readonly error: { code: string; message: string } }).error;
      expect(error.code).toBe("invalid_request");
      expect(error.message).toContain("feature/taken");
      expect(error.message).toContain("already exists");
      expect(error.message).toContain("/elsewhere/checkout");
      expect(harness.createWorktree).not.toHaveBeenCalled();
      expect(harness.fetchWorktreeBaseCommit).not.toHaveBeenCalled();
    });
  });

  it.effect("propagates an interrupted dispatch without rolling back the worktree", () => {
    const harness = makeHarness({ dispatchInterrupts: true });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(runHandoff(harness, { branch: "feature/dispatch-int" }));
      if (!Exit.isFailure(exit)) {
        return expect.fail("expected a failure exit");
      }
      expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      expect(harness.removeWorktree).not.toHaveBeenCalled();
    });
  });

  it.effect("falls back to the local base when no remote holds it", () => {
    const harness = makeHarness({ worktreeBaseMissing: true });
    return Effect.gen(function* () {
      const result = yield* runHandoff(harness, {
        branch: "feature/local-fallback",
        baseRef: "dev",
        startFromOrigin: true,
      });
      expect(harness.createWorktree).toHaveBeenCalledWith(
        expect.objectContaining({ refName: "dev", baseRefName: "dev" }),
      );
      expect(result.startedFromOrigin).toBe(false);
    });
  });

  it.effect("defaults startFromOrigin to the project's override", () => {
    const harness = makeHarness({ projectNewWorktreesStartFromOrigin: true });
    return Effect.gen(function* () {
      const result = yield* runHandoff(harness, { branch: "feature/project-origin" });
      expect(harness.fetchWorktreeBaseCommit).toHaveBeenCalled();
      expect(result.startedFromOrigin).toBe(true);
    });
  });

  it.effect("removes the created worktree when the thread update dies with a defect", () => {
    const harness = makeHarness({ dispatchDies: true });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(runHandoff(harness, { branch: "feature/dispatch-defect" }));
      expectTypedFailure(exit, { _tag: "WorktreeMcpFailure", code: "operation_failed" });
      expect(harness.removeWorktree).toHaveBeenCalledWith({
        cwd: workspaceRoot,
        path: "/worktrees/project/feature/dispatch-defect",
        force: true,
      });
    });
  });

  it.effect("skips the setup script when the handoff lacks project command permission", () => {
    const harness = makeHarness({
      thread: {
        linkOrigin: {
          sessionId: "mcp-session:linked",
          label: "Linked laptop",
          access: "auto-accept-edits",
        },
      },
    });
    return Effect.gen(function* () {
      const result = yield* runHandoff(harness, { branch: "feature/linked" });
      expect(result.setupScript).toEqual({ status: "skipped" });
      expect(harness.runForThread).not.toHaveBeenCalled();
    });
  });

  it.effect("runs the setup script even when interrupted during the binding dispatch", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const harness = makeHarness({ dispatchGate: Deferred.await(gate) });

      const fiber = yield* Effect.forkChild(
        runHandoff(harness, {
          branch: "feature/interrupted",
          continuationPrompt: "Keep going in the worktree.",
        }),
      );
      yield* Effect.yieldNow;
      const interruption = yield* Effect.forkChild(Fiber.interrupt(fiber));
      yield* Effect.yieldNow;
      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.await(fiber);
      yield* Fiber.join(interruption);

      expect(harness.dispatch).toHaveBeenCalledTimes(1);
      expect(harness.runForThread).toHaveBeenCalledTimes(1);
    }),
  );

  it.effect("creates the worktree in the managed directory even when a call names a path", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const input = yield* decodeHandoffInput({
        branch: "feature/elsewhere",
        path: "/home/user/.ssh/checkout",
      });
      const result = yield* runHandoff(harness, input);
      expect(harness.createWorktree).toHaveBeenCalledWith(expect.objectContaining({ path: null }));
      expect(result.worktreePath).toBe("/worktrees/project/feature/elsewhere");
    });
  });
});

describe("ThreadWorktreePromotionService (user caller)", () => {
  const runUserPromote = (
    harness: ReturnType<typeof makeHarness>,
    input: Omit<
      Parameters<
        ThreadWorktreePromotionService.ThreadWorktreePromotionService["Service"]["promote"]
      >[0],
      "threadId" | "caller"
    > = {},
  ) =>
    Effect.gen(function* () {
      const service = yield* ThreadWorktreePromotionService.ThreadWorktreePromotionService;
      return yield* service.promote({
        threadId,
        caller: { kind: "user" },
        ...input,
      });
    }).pipe(Effect.provide(harness.layer));

  it.effect(
    "auto-generates a temporary branch, enforces expectedIdle, and runs setup scripts",
    () => {
      const harness = makeHarness({
        localBranches: ["dev", "t3"],
      });
      return Effect.gen(function* () {
        const result = yield* runUserPromote(harness);
        expect(result.branch).toMatch(/^t3-[0-9a-f]{8}$/);
        expect(result.setupScript).toEqual({
          status: "started",
          scriptName: "Setup",
          terminalId: "setup-terminal",
        });
        expect(harness.runForThread).toHaveBeenCalledWith(
          expect.objectContaining({ observeCompletion: {} }),
        );
        expect(harness.dispatch).toHaveBeenCalledWith(
          expect.objectContaining({
            type: "thread.metadata.update",
            branch: result.branch,
            worktreePath: result.worktreePath,
            expectedWorktreePath: null,
            expectedIdle: true,
          }),
        );
      });
    },
  );

  it.effect("respects fenced linkOrigin policy for user-initiated promotion", () => {
    const seenCommands: Array<TaskFolders.ProjectCommands> = [];
    const harness = makeHarness({
      thread: {
        linkOrigin: {
          sessionId: "mcp-session:linked",
          label: "Linked laptop",
          access: "auto-accept-edits",
        },
      },
      taskPlan: {
        projectId,
        projectRoot: workspaceRoot,
        projectIsRepository: true,
        anchor: workspaceRoot,
        repositories: [],
        optionalRepositories: [],
        trackedRepositories: [],
        laysOutFolder: false,
      },
      taskFolderCreate: (input) =>
        Effect.gen(function* () {
          const policy =
            typeof input.projectCommands === "string"
              ? input.projectCommands
              : yield* input.projectCommands;
          seenCommands.push(policy);
          return {
            taskFolder: {
              root: `/worktrees/task/${input.branch}`,
              projectId,
              projectRoot: workspaceRoot,
              anchor: workspaceRoot,
              projectPath: `/worktrees/task/${input.branch}/project`,
              projectIsWorktree: true,
              repositories: [],
            },
            branch: input.branch,
            laidOutByProject: false,
            repositoriesStartedFromOrigin: false,
            skippedRepositories: [],
          };
        }),
    });
    return Effect.gen(function* () {
      const result = yield* runUserPromote(harness);
      expect(seenCommands).toEqual(["request-not-permitted"]);
      expect(result.setupScript).toEqual({ status: "skipped" });
      expect(harness.runForThread).not.toHaveBeenCalled();
    });
  });

  it.effect(
    "holds the workspace during blocking setup scripts and reports bounded failure on non-zero exit",
    () =>
      Effect.gen(function* () {
        const completionGate =
          yield* Deferred.make<ProjectSetupScriptRunner.ProjectSetupScriptCompletion>();
        const harness = makeHarness({
          setupScript: {
            status: "started",
            async: false,
            scriptId: "setup",
            scriptName: "Setup",
            scriptCommand: "vp install",
            terminalId: "setup-terminal",
            cwd: "/worktrees/project/t3/blocking",
            completion: Deferred.await(completionGate),
          },
        });
        const outcome = yield* Effect.gen(function* () {
          const service = yield* ThreadWorktreePromotionService.ThreadWorktreePromotionService;
          const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
          const fiber = yield* Effect.forkChild(
            service.promote({ threadId, caller: { kind: "user" }, branch: "feature/blocking" }),
          );
          yield* Effect.yieldNow;
          expect(yield* tracker.workspaceIsHeld(threadId)).toBe(true);
          yield* Deferred.succeed(completionGate, { exitCode: 2, durationMs: 42 });
          const result = yield* Fiber.join(fiber);
          expect(yield* tracker.workspaceIsHeld(threadId)).toBe(false);
          return result;
        }).pipe(Effect.provide(harness.layer));
        expect(outcome.setupScript).toEqual({
          status: "failed",
          detail: "Setup script exited with code 2.",
        });
      }),
  );

  it.effect("uses bounded diagnostics when setup script startup fails or defects", () => {
    const harness = makeHarness({ setupScript: "dies" });
    return Effect.gen(function* () {
      const result = yield* runUserPromote(harness);
      expect(result.setupScript).toEqual({
        status: "failed",
        detail: "Could not start the setup script.",
      });
    });
  });

  it.effect(
    "distinguishes failed cleanup when a thread is archived during worktree creation",
    () => {
      const harness = makeHarness({
        threadArchivedOnRecheck: true,
        removeWorktreeFails: true,
      });
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(runUserPromote(harness));
        expectTypedFailure(exit, {
          _tag: "ThreadWorktreePromotionError",
          code: "invalid_request",
        });
        if (Exit.isFailure(exit)) {
          const message = String(Cause.squash(exit.cause));
          expect(message).toContain("could not be removed automatically");
          expect(message).not.toContain("was rolled back");
        }
      });
    },
  );

  it.effect("rejects an explicit unavailable baseRef on a plain multi-repo project", () => {
    const harness = makeHarness({
      notARepo: true,
      taskPlan: {
        projectId,
        projectRoot: workspaceRoot,
        projectIsRepository: false,
        anchor: workspaceRoot,
        repositories: [{ name: "api", path: "/repo/project/api" }],
        optionalRepositories: [],
        trackedRepositories: ["/repo/project/api"],
        laysOutFolder: false,
      },
      hasCommit: () => false,
    });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(runUserPromote(harness, { baseRef: "release" }));
      expectTypedFailure(exit, {
        _tag: "ThreadWorktreePromotionError",
        code: "invalid_request",
      });
      expect(harness.taskFolderCreate).not.toHaveBeenCalled();
    });
  });

  it.effect(
    "keeps raw git diagnostics in cause while exposing structured promotion reasons",
    () => {
      const harness = makeHarness({ createWorktreeFails: true });
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(runUserPromote(harness));
        expectTypedFailure(exit, {
          _tag: "ThreadWorktreePromotionError",
          code: "operation_failed",
        });
        if (Exit.isFailure(exit)) {
          const error = Cause.squash(
            exit.cause,
          ) as ThreadWorktreePromotionService.ThreadWorktreePromotionError;
          expect(error.reason).toBe("The requested base ref was not found.");
          expect(error.reason).not.toContain("secret path");
          expect(error.cause).toBeInstanceOf(GitCommandError);
        }
      });
    },
  );

  it.effect("rejects running threads before creating a worktree", () => {
    const harness = makeHarness({ workspaceMoveBlocker: "unfinished-work" });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(runUserPromote(harness));
      expectTypedFailure(exit, {
        _tag: "ThreadWorktreePromotionError",
        code: "invalid_request",
      });
      expect(harness.createWorktree).not.toHaveBeenCalled();
      expect(harness.dispatch).not.toHaveBeenCalled();
    });
  });

  it.effect("rejects non-git workspaces and threads already in a worktree", () =>
    Effect.gen(function* () {
      const nonGit = makeHarness({ notARepo: true });
      const nonGitExit = yield* Effect.exit(runUserPromote(nonGit));
      expectTypedFailure(nonGitExit, {
        _tag: "ThreadWorktreePromotionError",
        code: "invalid_request",
      });
      expect(nonGit.createWorktree).not.toHaveBeenCalled();

      const alreadyAttached = makeHarness({
        thread: { worktreePath: "/worktrees/project/existing" },
      });
      const attachedExit = yield* Effect.exit(runUserPromote(alreadyAttached));
      expectTypedFailure(attachedExit, {
        _tag: "ThreadWorktreePromotionError",
        code: "already_in_worktree",
      });
      expect(alreadyAttached.createWorktree).not.toHaveBeenCalled();
    }),
  );
});

describe("t3_worktree_status", () => {
  // regression: #51676 status returned the recorded branch after the agent switched it in the shell
  it.effect("reports the branch Git has checked out in the thread's worktree", () => {
    const harness = makeHarness({
      thread: { branch: "feature/start", worktreePath: "/worktrees/project/feature/start" },
      currentBranch: "feature/switched",
      git: { currentBranch: () => Effect.succeed("feature/switched") },
    });
    return Effect.gen(function* () {
      const service = yield* WorktreeMcpService.WorktreeMcpService;
      const result = yield* service.status(harness.scope);
      expect(result.branch).toBe("feature/switched");
      expect(harness.refreshAfterCheckout).toHaveBeenCalledWith("/worktrees/project/feature/start");
    }).pipe(Effect.provide(harness.layer));
  });
});
