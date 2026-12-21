import {
  CommandId,
  isOrchestrationV2WorkActive,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
  MessageId,
  OrchestratorMcpFailure,
  type Swarm,
  type SwarmStranded,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { GitVcsDriver } from "../vcs/GitVcsDriver.ts";
import { DispatchModeLimit } from "./DispatchModeLimit.ts";
import { ACTIVE_RUN_STATUSES, ThreadManagementService } from "./ThreadManagementService.ts";
import { ThreadLaunchService } from "./ThreadLaunchService.ts";
import { cachedUsageLimits } from "./DelegatedTaskUsage.ts";
import { invalid, type Host, type Snapshot } from "./SwarmEngine.ts";
import {
  providerOptionDescriptors,
  refuseAgentModePick,
  resolveRuntimeMode,
} from "../mcp/delegatedTaskModes.ts";
import {
  modelCatalogSwitchedByOptions,
  requireAdvertisedModel,
  validateModelOptions,
  withWorkspaceModels,
} from "../mcp/OrchestratorMcpService.ts";
import { PeerForwarding } from "../peer/PeerForwarding.ts";
import { RemoteDelegation } from "../peer/RemoteDelegation.ts";
import { ProjectToolkit } from "../mcp/toolkits/project/tools.ts";

export function branchName(swarmId: string, name: string) {
  return `swarm/${swarmId}/${name}`;
}
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const busy = (thread: Pick<OrchestrationV2ThreadShell, "activeRunId" | "status">) =>
  thread.activeRunId !== null ||
  thread.status === "queued" ||
  ACTIVE_RUN_STATUSES.some((status) => status === thread.status);

// A completed parent can still own the checkout through a later queued run or a child.
export function holdsWorktree(
  thread: Pick<
    OrchestrationV2ThreadShell,
    | "activeRunId"
    | "status"
    | "activityRunStatus"
    | "pendingBackgroundTasks"
    | "runningSubagentCount"
  >,
  runs: readonly Pick<OrchestrationV2Run, "status" | "queueHeld">[],
  subagents: readonly Pick<OrchestrationV2Subagent, "status">[],
) {
  return (
    busy(thread) ||
    thread.activityRunStatus != null ||
    (thread.pendingBackgroundTasks?.length ?? 0) > 0 ||
    (thread.runningSubagentCount ?? 0) > 0 ||
    runs.some((run) =>
      run.status === "queued"
        ? !run.queueHeld
        : ACTIVE_RUN_STATUSES.some((status) => status === run.status),
    ) ||
    subagents.some((task) => isOrchestrationV2WorkActive(task.status))
  );
}
const isFailure = Schema.is(OrchestratorMcpFailure);
const asFailure = (cause: { message: string }) =>
  isFailure(cause) ? cause : invalid(cause.message);
export const makeLocalHost = Effect.gen(function* () {
  const threads = yield* ThreadManagementService;
  const launchService = yield* ThreadLaunchService;
  const projects = yield* ProjectService;
  const git = yield* GitVcsDriver;
  const fs = yield* FileSystem.FileSystem;
  const random = yield* SecureRandom.SecureRandom;
  const providers = yield* ProviderRegistry;
  const forwarding = yield* PeerForwarding;
  const remote = yield* RemoteDelegation;
  const here = yield* (yield* ServerEnvironment).getEnvironmentId;
  const root = Effect.fn("SwarmHost.root")(function* (projectId: Swarm["projectId"]) {
    const p = yield* projects.getById(projectId);
    if (Option.isNone(p)) return yield* invalid("Swarm project is missing.");
    return p.value.workspaceRoot;
  }, Effect.mapError(asFailure));
  const shell = Effect.fn("SwarmHost.shell")(function* (threadId: ThreadId) {
    const thread = yield* threads.getThreadShell(threadId);
    if (!thread || thread.deletedAt !== null) return yield* invalid("Swarm thread is missing.");
    return thread;
  }, Effect.mapError(asFailure));
  const base: Host["base"] = Effect.fn("SwarmHost.base")(function* (scope, requested) {
    const thread = yield* shell(scope.thread.threadId);
    const cwd = thread.worktreePath ?? (yield* root(thread.projectId));
    const baseBranch = requested ?? (yield* git.readCurrentBranch(cwd)) ?? "HEAD";
    const { commitSha } = yield* git.resolveCommit({ cwd, revision: requested ?? "HEAD" });
    return {
      projectId: thread.projectId,
      baseCommit: commitSha,
      baseBranch: baseBranch === "HEAD" ? commitSha : baseBranch,
    };
  }, Effect.mapError(asFailure));
  const launch: Host["launch"] = Effect.fn("SwarmHost.launch")(function* (scope, s, input, from) {
    const { thread: parent } = yield* threads.getThreadRecords(scope.thread.threadId, []);
    const coordinator = yield* shell(s.coordinatorThreadId);
    const { target, name, brief } = input;
    const environmentId = target?.environmentId ?? here;
    const linked = environmentId !== here;
    if (from && from.environmentId !== environmentId)
      return yield* invalid("inheritFrom must be on the target machine.");
    if (!linked && target?.projectId && target.projectId !== s.projectId)
      return yield* invalid("Local peers share the swarm project.");
    const inherited = parent.modelSelection;
    const instanceId = target?.providerInstanceId ?? inherited.instanceId;
    const model =
      target?.model ?? (instanceId === inherited.instanceId ? inherited.model : undefined);
    if (!model) return yield* invalid("A different provider account requires target.model.");
    const options =
      target?.options ??
      (instanceId === inherited.instanceId && model === inherited.model
        ? inherited.options
        : undefined) ??
      [];
    const branch = branchName(s.swarmId, name);
    const inheritedPath = from ? from.worktreePath : linked ? null : coordinator.worktreePath;
    if (from?.workspaceMode === "worktree" && !inheritedPath)
      return yield* invalid("The peer worktree is not ready.");
    const workspaceStrategy =
      input.workspace !== "inherit"
        ? { type: "worktree" as const, branch, baseRef: s.baseCommit, startFromOrigin: false }
        : inheritedPath
          ? { type: "existing_worktree" as const, worktreePath: inheritedPath }
          : { type: "root" as const };
    const title = `${s.title} / ${name}`;
    const text = `Swarm ${s.swarmId}, @${name}. Board tools: swarm_post, swarm_read, swarm_manage. @name in text is a reference only. In swarm_post, wake and steer start idle recipients now. For busy recipients, wake delivers after their turn and steer delivers between tool calls. Both accept peer names, coordinator or everyone.\n${s.goal ? encode(s.goal) + "\n" : ""}${brief}`;
    const key = `swarm:${s.swarmId}:${name}`;
    const common = {
      environmentId,
      providerInstanceId: instanceId,
      model,
      options,
      worktreePath: inheritedPath,
      branch:
        input.workspace === "inherit"
          ? from
            ? from.branch
            : linked
              ? null
              : coordinator.branch
          : branch,
    };
    if (linked) {
      const projectId = yield* remote.resolveRemoteProject(
        scope,
        environmentId,
        s.projectId,
        target?.projectId,
      );
      const result = yield* forwarding.call(
        scope,
        ProjectToolkit.tools.t3_thread_launch,
        environmentId,
        {
          projectId,
          title,
          modelSelection: { instanceId, model, options },
          workspaceStrategy,
          message: text,
          clientRequestId: key,
        },
      );
      return {
        ...common,
        threadId: result.threadId,
        worktreePath: workspaceStrategy.type === "worktree" ? null : inheritedPath,
      };
    }
    const provider = withWorkspaceModels(
      yield* providers.getProviders,
      inheritedPath ?? (yield* root(s.projectId)),
    ).find((p) => p.instanceId === instanceId);
    if (!provider) return yield* invalid("Unknown provider instance.");
    yield* refuseAgentModePick({
      callerRuntimeMode: parent.runtimeMode,
      picked: options,
      held: instanceId === inherited.instanceId ? inherited.options : undefined,
      descriptors: providerOptionDescriptors(provider),
    });
    const catalog = modelCatalogSwitchedByOptions(provider, model, options);
    if (target?.model && !catalog) yield* requireAdvertisedModel(provider, model);
    const validated = yield* validateModelOptions(provider, model, options, catalog);
    const modelSelection = { instanceId, model, options: validated ?? options };
    const runtimeMode = yield* resolveRuntimeMode(parent.runtimeMode, undefined, {
      modelSelection,
      supportedRuntimeModes: provider.supportedRuntimeModes,
    });
    if (workspaceStrategy.type === "worktree")
      yield* launchService.checkWorktreeBase({ projectId: s.projectId, workspaceStrategy });
    const result = yield* launchService.launch({
      commandId: CommandId.make(key),
      projectId: s.projectId,
      title,
      titleRenamed: true,
      modelSelection,
      runtimeMode,
      interactionMode: parent.interactionMode,
      ...(parent.toolOverrides ? { toolOverrides: parent.toolOverrides } : {}),
      workspaceStrategy,
      initialMessage: { text, senderThreadId: parent.id, attachments: [] },
      createdBy: "agent",
      creationSource: "mcp",
      ...(parent.linkOrigin ? { linkOrigin: parent.linkOrigin } : {}),
    });
    return {
      ...common,
      threadId: result.threadId,
      options: modelSelection.options,
      worktreePath: result.projection.thread.worktreePath,
    };
  }, Effect.mapError(asFailure));
  const snapshot = Effect.fn("SwarmHost.snapshot")(function* (
    threadId: ThreadId,
  ): Effect.fn.Return<Snapshot, OrchestratorMcpFailure> {
    const t = yield* shell(threadId);
    const { threadTokens } = yield* threads
      .getThreadRecords(threadId, ["threadTokens"])
      .pipe(Effect.mapError(asFailure));
    const quota = yield* cachedUsageLimits(providers, t.providerInstanceId);
    return {
      worktreePath: t.worktreePath,
      branch: t.branch,
      busy: busy(t),
      runId: t.latestRunId,
      updatedAt: DateTime.toEpochMillis(t.updatedAt),
      failure:
        t.status === "failed" || t.status === "interrupted" || t.status === "cancelled"
          ? (t.lastError ?? `Turn ${t.status}`)
          : null,
      quota: quota ?? null,
      tokens: {
        input: threadTokens?.inputTokens ?? 0,
        output: threadTokens?.outputTokens ?? 0,
        total: threadTokens?.totalTokens ?? 0,
        status: threadTokens?.status ?? "unavailable",
      },
    };
  });
  const isBusy: Host["isBusy"] = Effect.fn("SwarmHost.isBusy")(function* (s, p) {
    return busy(yield* shell(p?.threadId ?? s.coordinatorThreadId));
  });
  const send: Host["send"] = Effect.fn("SwarmHost.send")(function* (s, p, text, key, mode) {
    const threadId = p?.threadId ?? s.coordinatorThreadId;
    const limits = yield* shell(s.coordinatorThreadId);
    yield* threads
      .sendToThread({
        projectId: s.projectId,
        threadId,
        commandId: CommandId.make(key),
        messageId: MessageId.make(key),
        text,
        attachments: [],
        mode,
        createdBy: "agent",
        creationSource: "mcp",
      })
      .pipe(Effect.provideService(DispatchModeLimit, limits));
  }, Effect.mapError(asFailure));
  const stop: Host["stop"] = Effect.fn("SwarmHost.stop")(function* (s, p) {
    const target = yield* shell(p.threadId);
    const limits = yield* shell(s.coordinatorThreadId);
    yield* threads
      .dispatch({
        type: "thread.stop",
        threadId: p.threadId,
        commandId: CommandId.make(yield* random.uuidV4()),
        reason: "Swarm peer stopped.",
      })
      .pipe(Effect.provideService(DispatchModeLimit, limits));
    if (target.activeRunId !== null) {
      const ended = yield* threads.waitForThread({
        threadId: p.threadId,
        projectId: s.projectId,
        runId: target.activeRunId,
        timeoutMs: 45000,
      });
      if (ended.timedOut || (yield* shell(p.threadId)).activeRunId !== null)
        return yield* invalid(
          "Stop requested. The peer is still working after the 45 second wait. Worktree retained. Retry after it stops.",
        );
    }
  }, Effect.mapError(asFailure));
  const working = Effect.fn("SwarmHost.working")(function* (
    rootThread: OrchestrationV2ThreadShell,
  ) {
    const stack = [rootThread.id];
    const seen = new Set<ThreadId>();
    while (stack.length) {
      const id = stack.pop()!;
      if (seen.has(id)) continue;
      seen.add(id);
      const thread = id === rootThread.id ? rootThread : yield* threads.getThreadShell(id);
      if (!thread || thread.deletedAt !== null) continue;
      const { runs, subagents } = yield* threads.getThreadRecords(id, ["runs", "subagents"], {
        runStatuses: [...ACTIVE_RUN_STATUSES, "queued"],
      });
      if (holdsWorktree(thread, runs, subagents)) return true;
      for (const task of subagents)
        if (task.origin === "app_owned" && task.childThreadId) stack.push(task.childThreadId);
    }
    return false;
  }, Effect.mapError(asFailure));
  const inspect: Host["inspect"] = Effect.fn("SwarmHost.inspect")(function* (s, p) {
    const t = yield* shell(p.threadId);
    const worktreePath = p.worktreePath ?? t.worktreePath;
    const check: SwarmStranded = {
      name: p.name,
      worktreePath,
      branch: p.branch ?? t.branch,
      working: yield* working(t),
      dirty: false,
      unmerged: false,
    };
    if (p.workspaceMode === "inherit" || !worktreePath) return check;
    const cwd = yield* root(s.projectId);
    return yield* inspectWorktree(git, fs, cwd, worktreePath, check, s);
  }, Effect.mapError(asFailure));
  const remove: Host["remove"] = Effect.fn("SwarmHost.remove")(function* (s, p, force) {
    if (p.workspaceMode !== "worktree" || !p.worktreePath || !(yield* fs.exists(p.worktreePath)))
      return;
    if (!force && (yield* working(yield* shell(p.threadId))))
      return yield* invalid("Swarm checkout ownership changed. Worktree retained.");
    const cwd = yield* root(s.projectId);
    if (
      p.worktreePath === cwd ||
      p.branch !== branchName(s.swarmId, p.name) ||
      (yield* git.readCurrentBranch(p.worktreePath)) !== p.branch
    )
      return yield* invalid("Swarm checkout ownership changed. Worktree retained.");
    yield* git.removeWorktree({ cwd, path: p.worktreePath, force });
  }, Effect.mapError(asFailure));
  return { here, base, launch, snapshot, shell, isBusy, send, stop, inspect, remove };
});
export const inspectWorktree = Effect.fn("SwarmHost.inspectWorktree")(function* (
  git: GitVcsDriver["Service"],
  fs: FileSystem.FileSystem,
  cwd: string,
  worktreePath: string,
  check: SwarmStranded,
  s: Pick<Swarm, "baseBranch" | "baseCommit">,
) {
  const base = yield* git
    .resolveCommit({ cwd, revision: s.baseBranch })
    .pipe(Effect.orElseSucceed(() => ({ commitSha: s.baseCommit })));
  if (!(yield* fs.exists(worktreePath))) {
    const present =
      check.branch !== null && (yield* git.listLocalBranchNames(cwd)).includes(check.branch);
    const unmerged =
      present &&
      !!(yield* git.execute({
        cwd,
        operation: "Swarm.unmerged",
        args: ["rev-list", "--max-count=1", "refs/heads/" + check.branch, "--not", base.commitSha],
      })).stdout;
    return { ...check, worktreePath: null, unmerged };
  }
  const status = yield* git.execute({
    cwd: worktreePath,
    operation: "Swarm.status",
    args: ["status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none"],
  });
  const ahead = yield* git.execute({
    cwd: worktreePath,
    operation: "Swarm.unmerged",
    args: [
      "rev-list",
      "--max-count=1",
      "HEAD",
      ...(check.branch ? ["refs/heads/" + check.branch] : []),
      "--not",
      base.commitSha,
    ],
  });
  return { ...check, dirty: !!status.stdout, unmerged: !!ahead.stdout };
}, Effect.mapError(asFailure));
