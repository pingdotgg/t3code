import {
  CommandId,
  type EnvironmentId,
  type OrchestrationV2ThreadShell,
  OrchestratorMcpFailure,
  OrchestratorMcpListScheduledTasksResult,
  OrchestratorMcpThreadReadResult,
  type Project,
  ProjectId,
  repositoryGroupingKeyOf,
  type RepositoryIdentity,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import { truncate } from "@t3tools/shared/String";
import { workspaceRelativeFilePath } from "@t3tools/shared/path";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { unavailable } from "../mcp/threadAccess.ts";
import { ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";

type Args = Record<string, unknown>;
type Caller = OrchestrationV2ThreadShell;
const isProjectId = Schema.is(ProjectId);
const isThreadId = Schema.is(ThreadId);

/** Forks can share an upstream, and monorepo folders can share a remote. */
export function projectMatch(workspaceRoot: string, identity: RepositoryIdentity | null) {
  const folder = workspaceRelativeFilePath(workspaceRoot, identity?.rootPath);
  if (!identity || folder === null) return undefined;
  const key = repositoryGroupingKeyOf(identity);
  return {
    key,
    matches: ({
      workspaceRoot,
      repositoryIdentity,
    }: Pick<Project, "workspaceRoot" | "repositoryIdentity">) =>
      repositoryIdentity != null &&
      repositoryGroupingKeyOf(repositoryIdentity) === key &&
      workspaceRelativeFilePath(workspaceRoot, repositoryIdentity.rootPath) === folder,
  };
}

function operation(tool: string, args: Args) {
  switch (tool) {
    case "t3_thread_launch":
      return args.delegatedFrom ? "Delegate a task" : "Start a thread";
    case "t3_thread_send":
    case "t3_thread_send_attachments":
      return "Send a message";
    case "t3_queue":
      if (args.action === "edit") return "Edit a queued message";
      if (args.action === "reorder") return "Reorder queued work";
      if (args.action === "promote_to_steer") return "Steer a running turn";
      return undefined;
    case "t3_thread_update":
      return args.action === "regenerate_title" ? "Generate a new thread title" : undefined;
    case "t3_thread_organize":
      return args.action === "settle" ? "Settle the thread and run its cleanup" : undefined;
    case "t3_pending_request":
      return args.action === "respond" ? "Answer a question" : undefined;
    case "t3_thread_transfer":
      if (args.action === "fork") return "Fork a thread";
      if (args.action === "merge_back") return "Merge thread context";
      return undefined;
    case "schedule_task":
      if (args.scheduledTaskId === undefined) return "Schedule work";
      if (
        args.enabled === false &&
        Object.keys(args).every((key) => key === "scheduledTaskId" || key === "enabled")
      )
        return undefined;
      return "Change a scheduled task";
    case "run_scheduled_task_now":
      return "Run a scheduled task";
    case "watch_pull_request":
      return "Wake a thread on pull request updates";
    case "write_pull_request_guides":
      return "Start pull request reviews";
    default:
      return undefined;
  }
}

const stopped = new OrchestratorMcpFailure({
  code: "parent_not_active",
  message: "The turn requesting remote work ended. No work was sent.",
});
const changed = new OrchestratorMcpFailure({
  code: "invalid_request",
  message: "The destination changed during approval. No work was sent.",
});

export const make = Effect.gen(function* () {
  const threads = yield* Threads.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectService.ProjectService;
  const identities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const links = yield* PeerLinks.PeerLinks;
  const peers = yield* PeerMcpClient.PeerMcpClient;
  const random = yield* SecureRandom.SecureRandom;

  const approve = Effect.fn("RemoteWork.approve")(function* (caller: Caller, prompt: string) {
    const { id: threadId, activeRunId: runId } = caller;
    if (runId === null) return yield* stopped;
    const requestId = RuntimeRequestId.make(`remote-work:${yield* random.uuidV4()}`);
    const answer = yield* Effect.acquireUseRelease(
      threads.dispatch({
        type: "remote-work.request",
        commandId: CommandId.make(`ask:${requestId}`),
        threadId,
        runId,
        requestId,
        prompt,
      }),
      ({ sequence }) =>
        threads.streamStoredEventsFrom({ threadId, afterSequence: sequence }).pipe(
          Stream.filter(
            ({ event }) =>
              (event.type === "runtime-request.updated" &&
                event.payload.id === requestId &&
                event.payload.status !== "pending") ||
              (event.type === "run.updated" &&
                event.payload.id === runId &&
                Threads.isTerminalRunStatus(event.payload.status)) ||
              (event.type === "turn-item.updated" &&
                event.runId === runId &&
                event.payload.type === "run_interrupt_request") ||
              event.type === "thread.archived" ||
              event.type === "thread.deleted",
          ),
          Stream.runHead,
          Effect.map((stored) => Option.getOrUndefined(stored)?.event),
        ),
      (_, exit) =>
        Exit.isSuccess(exit) && exit.value?.type === "runtime-request.updated"
          ? Effect.void
          : threads
              .dispatch({
                type: "runtime-request.respond",
                commandId: CommandId.make(`cancel:${requestId}`),
                threadId,
                requestId,
                decision: "cancel",
              })
              .pipe(Effect.ignore),
    ).pipe(Effect.mapError(unavailable));
    if (answer?.type !== "runtime-request.updated" || answer.payload.status !== "resolved")
      return yield* stopped;
    if (answer.payload.decision !== "accept") {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: "Remote work was declined. Do not retry or substitute another project.",
      });
    }
  });

  const authorize = Effect.fn("RemoteWork.authorize")(function* (
    caller: Caller | undefined,
    environmentId: EnvironmentId,
    limits: PeerMcpClient.PeerCallLimits,
    tool: string,
    args: Args,
  ) {
    const action = operation(tool, args);
    if (action === undefined) return;
    if (caller === undefined) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message:
          "Starting work through a linked machine requires a T3 thread to confirm the destination.",
      });
    }

    const read = <S extends Schema.Decoder<unknown>>(name: string, success: S, input: Args) =>
      peers.call({ environmentId, limits, tool: name, success, arguments: input });
    const readThread = (threadId: ThreadId) =>
      read("t3_thread_read", OrchestratorMcpThreadReadResult, {
        threadId,
        limit: 1,
        runLimit: 1,
        maxCharsPerItem: 1,
      }).pipe(Effect.map(({ thread }) => thread));
    const readTarget = Effect.fn("RemoteWork.readTarget")(function* () {
      const scheduledTaskId =
        tool === "run_scheduled_task_now" ? args.taskId : args.scheduledTaskId;
      if (scheduledTaskId !== undefined) {
        const { tasks } = yield* read(
          "list_scheduled_tasks",
          OrchestratorMcpListScheduledTasksResult,
          { scheduledTaskId },
        );
        const task = tasks.find((task) => task.scheduledTaskId === scheduledTaskId);
        if (task === undefined)
          return yield* new OrchestratorMcpFailure({
            code: "task_not_found",
            message: "The scheduled task was not found on the linked machine.",
          });
        if (
          task.boundThreadId !== null &&
          (yield* readThread(task.boundThreadId)).projectId !== task.projectId
        )
          return yield* changed;
        return {
          projectId: task.projectId,
          title: task.title,
          prompt: task.prompt,
          boundThreadId: task.boundThreadId,
        };
      }
      if (tool === "t3_thread_launch" || tool === "schedule_task") {
        return { projectId: isProjectId(args.projectId) ? args.projectId : undefined };
      }
      if (tool === "write_pull_request_guides") return { projectId: undefined };
      const threadId = args.action === "merge_back" ? args.targetThreadId : args.threadId;
      if (!isThreadId(threadId))
        return yield* new OrchestratorMcpFailure({
          code: "target_required",
          message: "Specify the destination thread on the linked machine.",
        });
      const thread = yield* readThread(threadId);
      return { projectId: thread.projectId, title: thread.title };
    });

    const target = yield* readTarget();
    const requested = target.projectId;
    const source = yield* projects
      .getById(caller.projectId)
      .pipe(
        Effect.mapError(unavailable),
        Effect.flatMap(
          Option.match({ onNone: () => Effect.fail(stopped), onSome: Effect.succeed }),
        ),
      );
    const scratch = tool === "t3_thread_launch" && args.scratch === true;
    let selected: Project | undefined;
    if (!scratch && tool !== "write_pull_request_guides") {
      const sourceMatch = projectMatch(
        source.workspaceRoot,
        yield* identities.resolve(source.workspaceRoot),
      );
      const matches = new Map<ProjectId, string>();
      let cursor: number | null = 0;
      while (cursor !== null) {
        const page: typeof ProjectToolkit.tools.t3_project_list.successSchema.Type = yield* read(
          "t3_project_list",
          ProjectToolkit.tools.t3_project_list.successSchema,
          { cursor, limit: 100 },
        );
        for (const project of page.projects) {
          if (project.id === requested) selected = project;
          if (sourceMatch?.matches(project)) {
            matches.set(project.id, project.workspaceRoot);
          }
        }
        cursor = page.nextCursor;
      }
      const match = matches.size === 1 ? matches.keys().next().value : undefined;
      if (match !== undefined && (requested === undefined || requested === match)) {
        if (requested === undefined) args.projectId = match;
        return;
      }
      if (selected === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            requested !== undefined
              ? "The project was not found on the linked machine. No work was sent."
              : matches.size === 0
                ? "No matching project on the linked machine. Stop and tell the user. Never substitute an unrelated project."
                : `Several checkouts match. Specify a project to request approval. ${Array.from(matches, ([id, root]) => `${root} (${id})`).join(", ")}.`,
        });
      }
    }
    const link = yield* links
      .get(environmentId)
      .pipe(Effect.mapError(unavailable), Effect.map(Option.getOrUndefined));
    if (!link) return yield* changed;
    const destination = selected
      ? `“${selected.title}” (${selected.workspaceRoot})`
      : scratch
        ? "a new scratch folder"
        : "temporary review checkouts";
    const detail = args.message ?? args.text ?? args.prompt ?? target.prompt ?? args.title;
    yield* approve(
      caller,
      [
        `${action} on ${link.label} in ${destination}?`,
        `Requested by “${source.title}”. ${tool === "schedule_task" ? "This schedule can start future runs without another approval." : "Allow this operation once."}`,
        target.title,
        typeof detail === "string" ? truncate(detail, 500) : undefined,
      ]
        .filter(Boolean)
        .join("\n\n"),
    );
    if (selected) {
      const current = yield* read(
        "t3_project_read",
        ProjectToolkit.tools.t3_project_read.successSchema,
        { projectId: selected.id },
      );
      const confirmed = yield* readTarget();
      if (
        current.id !== selected.id ||
        current.workspaceRoot !== selected.workspaceRoot ||
        confirmed.projectId !== selected.id ||
        confirmed.prompt !== target.prompt ||
        confirmed.boundThreadId !== target.boundThreadId
      )
        return yield* changed;
    }
    const live = yield* threads.getThreadShell(caller.id).pipe(Effect.mapError(unavailable));
    // The run stays active until Stop finishes, so a Stop after Allow once shows only as a request.
    const stopRequested =
      caller.activeRunId !== null &&
      (yield* projections
        .hasRunInterruptRequest(caller.id, caller.activeRunId)
        .pipe(Effect.mapError(unavailable)));
    if (
      stopRequested ||
      !live ||
      live.activeRunId !== caller.activeRunId ||
      live.projectId !== caller.projectId ||
      live.archivedAt !== null ||
      live.deletedAt !== null ||
      live.providerInstanceId !== caller.providerInstanceId ||
      live.runtimeMode !== caller.runtimeMode ||
      live.interactionMode !== caller.interactionMode
    )
      return yield* stopped;
  });
  return authorize;
});
