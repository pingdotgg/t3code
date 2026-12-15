import {
  type OrchestrationV2AppThread,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadProjection,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Equal from "effect/Equal";

export class WorkspaceBindingError extends Schema.TaggedError<
  WorkspaceBindingError,
  { readonly brand: unique symbol }
>()("WorkspaceBindingError", {
  threadId: ThreadId,
  reason: Schema.Literals([
    "stale-revision",
    "wrong-project",
    "busy",
    "invalid-primary",
    "invalid-preparing-run",
  ]),
}) {
  override get message(): string {
    return `Cannot bind the thread workspace (${this.reason}).`;
  }
}

export function planWorkspaceBinding(input: {
  readonly command: Extract<
    OrchestrationV2ServerCommand,
    { readonly type: "thread.workspace.bind" }
  >;
  readonly projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "providerSessions" | "runtimeRequests"
  >;
  readonly now: DateTime.Utc;
}): Result.Result<OrchestrationV2AppThread, WorkspaceBindingError> {
  const { command, projection, now } = input;
  const { thread } = projection;
  const reject = (reason: WorkspaceBindingError["reason"]) =>
    Result.fail(new WorkspaceBindingError({ threadId: thread.id, reason }));
  if (thread.projectId !== command.workspace.projectId) return reject("wrong-project");
  if (
    (thread.workspace?.id ?? null) !== command.expectedWorkspaceRevisionId ||
    command.workspace.previousRevisionId !== command.expectedWorkspaceRevisionId ||
    thread.workspace?.id === command.workspace.id
  )
    return reject("stale-revision");
  if (
    command.preparingRunId !== undefined &&
    !projection.runs.some((run) => run.id === command.preparingRunId && run.status === "preparing")
  ) {
    return reject("invalid-preparing-run");
  }
  if (
    thread.deletedAt !== null ||
    (thread.archivedAt !== null && !command.restoringFromCleanup) ||
    projection.runs.some(
      (run) =>
        ["queued", "preparing", "starting", "running", "waiting"].includes(run.status) &&
        !(run.id === command.preparingRunId && run.status === "preparing") &&
        !(
          (command.preparingRunId !== undefined ||
            command.expectedWorkspaceRevisionId === null ||
            command.restoringFromCleanup === true) &&
          run.status === "queued"
        ),
    ) ||
    projection.providerSessions.some((session) => session.status !== "stopped") ||
    projection.runtimeRequests.some((request) => request.status === "pending")
  )
    return reject("busy");
  if (
    command.restoringFromCleanup &&
    (thread.workspace === undefined ||
      !Equal.equals(thread.workspace.bindings, command.workspace.bindings) ||
      thread.workspace.resources.length !== command.workspace.resources.length ||
      thread.workspace.resources.some(
        (resource) =>
          !command.workspace.resources.some(
            (next) =>
              next.id === resource.id &&
              next.storeId === resource.storeId &&
              next.checkoutRoot === resource.checkoutRoot &&
              next.ownership === resource.ownership &&
              next.identity.commonDirIdentity === resource.identity.commonDirIdentity,
          ),
      ))
  )
    return reject("stale-revision");
  const primary = command.workspace.bindings.find(
    (binding) => binding.rootId === command.workspace.primaryRootId,
  );
  const primaryResource = command.workspace.resources.find(
    (resource) => resource.id === primary?.resourceId,
  );
  if (!primary || !primaryResource) return reject("invalid-primary");
  return Result.succeed({
    ...thread,
    workspace: command.workspace,
    projectWorkspaceRoot: primary.sourcePathAtBind,
    worktreePath: command.workspace.mode === "isolated" ? primaryResource.checkoutRoot : null,
    branch: primary.launchBranch,
    activeProviderThreadId: null,
    updatedAt: now,
  });
}
