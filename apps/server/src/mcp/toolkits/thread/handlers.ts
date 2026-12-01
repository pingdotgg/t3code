import {
  type CommandId,
  MessageId,
  type ProjectIconOverride,
  type RuntimeRequestId,
  type ThreadFolderError,
  type ThreadFolderRule,
  ThreadFolderId,
  type ThreadFolderMutation,
  threadFolderPath,
  ThreadSideTaskId,
  ThreadId,
  BoardCardId,
  type BoardCard,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type RunId,
  OrchestratorMcpFailure,
  type OrchestrationV2Command,
  blockerHolds,
  blockersOf,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import { modelSelectionCommandType } from "@t3tools/shared/model";
import { topOfPinnedRunOrderKey } from "@t3tools/shared/pinOrderKey";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  dispatchFailure,
  newCommandId,
  readCaller,
  readThread,
  unavailable,
} from "../../threadAccess.ts";
import { providerOptionDescriptors, refuseAgentModePick } from "../../delegatedTaskModes.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import type * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadMessageIntake from "../../../orchestration-v2/ThreadMessageIntake.ts";
import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import * as ScheduledTasks from "../../../scheduledTasks/ScheduledTaskService.ts";
import * as ThreadFolders from "../../../threadFolders/ThreadFolderService.ts";
import * as ThreadSideTasks from "../../../threadSideTasks/ThreadSideTaskService.ts";
import * as Board from "../../../board/BoardService.ts";
import { checkOutputs, collectGitFacts, uncommittedFiles } from "../../../board/BoardFacts.ts";
import { threadWorkspaceRoot } from "../../../project/threadWorkspaceRoot.ts";
import { queuedRunsInDeliveryOrder } from "../../../orchestration-v2/QueuedRunOrder.ts";
import { ThreadToolkit } from "./tools.ts";

function queueEntry(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  runId: RunId,
  limit: number,
) {
  const run = projection.runs.find((run) => run.id === runId && run.status === "queued");
  const message = projection.messages.find((message) => message.id === run?.userMessageId);
  if (run === undefined || message === undefined) return undefined;
  const characters = Array.from(message.text);
  return {
    queuedRunId: run.id,
    text: characters.slice(0, limit).join(""),
    truncated: characters.length > limit,
  };
}
const dispatch = Effect.fn("mcp.dispatchThreadCommand")(function* (
  threadId: ThreadId | undefined,
  command: (common: { commandId: CommandId; threadId: ThreadId }) => OrchestrationV2Command,
) {
  const { threads, projection } = yield* readThread(threadId);
  const result = yield* threads
    .dispatch(command({ commandId: yield* newCommandId(), threadId: projection.thread.id }))
    .pipe(Effect.mapError(dispatchFailure));
  return { sequence: result.sequence };
});

/**
 * Places an agent pin at the top of the Pinned section, as a client pin is placed.
 * Without a key the sidebar sorts the pin below every keyed pin. Ordering is
 * best effort: if the index cannot be read, the pin still lands, keyless.
 */
const topOfPinnedRunKey = Effect.fn("mcp.topOfPinnedRunKey")(function* (
  threads: Pick<ThreadManagement.ThreadManagementService["Service"], "listActiveShellIndex">,
) {
  const index = yield* threads.listActiveShellIndex().pipe(Effect.orElseSucceed(() => null));
  if (index === null) return undefined;
  const pinnedKeys = index.flatMap((entry) => (entry.pinnedAt == null ? [] : [entry.pinOrderKey]));
  return topOfPinnedRunOrderKey(pinnedKeys) ?? undefined;
});

const readQuestion = Effect.fn("mcp.readQuestion")(function* (input: {
  threadId?: ThreadId | undefined;
  requestId: RuntimeRequestId;
}) {
  const context = yield* readThread(input.threadId, ["runtimeRequests", "turnItems"]);
  const request = context.projection.runtimeRequests.find(
    (request) => request.id === input.requestId && request.kind === "user_input",
  );
  const item = context.projection.turnItems.find(
    (item) => item.type === "user_input_request" && item.requestId === input.requestId,
  );
  if (request === undefined || item?.type !== "user_input_request")
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "The pending user-input request was not found.",
    });
  if (request.status !== "pending")
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message:
        request.status === "resolved"
          ? "The user-input request was already answered."
          : `The user-input request is no longer pending (${request.status}).`,
    });
  return { ...context, request, item };
});
/** A field the chosen action needs. `null` counts as given, as in `beforeRunId: null`. */
/**
 * The most steps an agent may give one task still to do. Steps are a task's checkpoints; a longer
 * list is actions written one by one, which the board would show as a wall of lines.
 */
const MAX_AGENT_STEPS = 12;
const tooManySteps = (title: string | null, count: number) =>
  new OrchestratorMcpFailure({
    code: "invalid_request",
    message: `${title === null ? "This task" : `“${title}”`} has ${count} steps to do; keep 3 to 8, at most ${MAX_AGENT_STEPS}. A step is a stage that can be checked once it is done: merge the small actions inside it into one step, and send the list again.`,
  });
/** A live task of the requirement with the same title as one about to be added. */
const sameTask = (
  cards: ReadonlyArray<BoardCard>,
  requirementId: BoardCardId,
  titles: ReadonlyArray<string>,
) => {
  const wanted = new Set(titles.map((title) => title.trim().toLowerCase()));
  return cards.find(
    (card) =>
      card.parentCardId === requirementId &&
      card.archivedAt === null &&
      !card.draft &&
      wanted.has(card.title.trim().toLowerCase()),
  );
};
const duplicateTask = (card: BoardCard) =>
  new OrchestratorMcpFailure({
    code: "invalid_request",
    message: `“${card.title}” is already a task of this requirement (${card.id}). Change that task instead of adding it again: the thread working on it updates its steps with board_set_steps.`,
  });

const boardFailure = (error: { readonly message: string }) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });

/** The calling thread and the board, for tools that act on the thread's own card. */
const boardThread = Effect.fn("mcp.boardThread")(function* (tool: string) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.thread === undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: `${tool} works inside a thread: it acts on that thread's board card.`,
    });
  }
  return { threadId: scope.thread.threadId, board: yield* Board.BoardService };
});

/**
 * The card a thread works on. A side chat sits on no card of its own; it works on what the
 * thread it branched from does.
 */
const workingCardOf = Effect.fn("mcp.boardWorkingCardOf")(function* (threadId: ThreadId) {
  const board = yield* Board.BoardService;
  const { threads } = yield* readCaller();
  let current: ThreadId | null = threadId;
  for (let depth = 0; current !== null && depth < 8; depth++) {
    const card = yield* board.cardForThread(current).pipe(Effect.mapError(boardFailure));
    if (card !== null) return card;
    const shell: OrchestrationV2ThreadShell | null = yield* threads
      .getThreadShell(current)
      .pipe(Effect.orElseSucceed(() => null));
    current = shell?.lineage.parentThreadId ?? null;
  }
  return null;
});

/** The requirement a thread works on: its card's requirement, or its card when that is top level. */
const requirementOf = Effect.fn("mcp.boardRequirementOf")(function* (threadId: ThreadId) {
  const card = yield* workingCardOf(threadId);
  return card === null ? null : (card.parentCardId ?? card.id);
});

/** The card a board tool acts on: the one named, or the thread's own. */
const targetCard = Effect.fn("mcp.boardTargetCard")(function* (
  threadId: ThreadId,
  cardId: BoardCardId | undefined,
) {
  if (cardId === undefined) {
    const own = yield* workingCardOf(threadId);
    if (own === null) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "This thread is on no board card; pass `cardId` (board_find_cards finds it).",
      });
    }
    return own;
  }
  const board = yield* Board.BoardService;
  const { cards } = yield* board.list().pipe(Effect.mapError(boardFailure));
  const card = cards.find((entry) => entry.id === cardId);
  if (card === undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: `No card ${cardId} on the board; board_find_cards finds cards by title.`,
    });
  }
  return card;
});

/** A side chat adds tasks and cards; taking, finishing and planning stay with the main thread. */
const refuseSideChat = Effect.fn("mcp.boardRefuseSideChat")(function* (
  threadId: ThreadId,
  tool: string,
) {
  const { threads } = yield* readCaller();
  const shell = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
  if (shell?.lineage.sideChat === true) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: `${tool} is for the main thread. A side chat can add tasks with board_add_task or cards with board_add_card.`,
    });
  }
});

/**
 * What is wrong with how a plan's sub-requirements are laid out, if anything: each has no steps
 * and at least two tasks naming it in `partOf`; `partOf` names one of them; and a
 * sub-requirement's task waits only on tasks of the same sub-requirement.
 */
export function planShapeProblem(
  tasks: ReadonlyArray<{
    readonly ref: string;
    readonly title: string;
    readonly subRequirement?: boolean | undefined;
    readonly partOf?: string | undefined;
    readonly waitsOn?: ReadonlyArray<string> | undefined;
    readonly steps?: ReadonlyArray<unknown> | undefined;
  }>,
): string | null {
  const byRef = new Map(tasks.map((task) => [task.ref, task]));
  for (const task of tasks) {
    if (task.subRequirement === true) {
      if (task.partOf !== undefined) {
        return `“${task.title}” is a sub-requirement; sub-requirements go one level deep, so it cannot be part of another.`;
      }
      if ((task.steps ?? []).length > 0) {
        return `“${task.title}” is a sub-requirement: give its steps to its tasks, not to it.`;
      }
      const parts = tasks.filter((other) => other.partOf === task.ref).length;
      if (parts < 2) {
        return `“${task.title}” has ${parts} task${parts === 1 ? "" : "s"}. A sub-requirement holds several tasks; make it an ordinary task with steps instead.`;
      }
      continue;
    }
    if (task.partOf === undefined) continue;
    if (byRef.get(task.partOf)?.subRequirement !== true) {
      return `“${task.title}” is part of “${task.partOf}”, which is no sub-requirement of this plan.`;
    }
    const outside = (task.waitsOn ?? []).find((ref) => byRef.get(ref)?.partOf !== task.partOf);
    if (outside !== undefined) {
      return `“${task.title}” waits on “${outside}” outside its sub-requirement. Put that in the sub-requirement's own \`waitsOn\` instead.`;
    }
  }
  return null;
}

/** A requirement's tasks that can start now, in plan order. */
function readyTasks(cards: ReadonlyArray<BoardCard>, requirementId: BoardCardId) {
  const byId = new Map(cards.map((card) => [card.id, card]));
  return (
    cards
      .filter(
        (card) =>
          card.parentCardId === requirementId &&
          card.archivedAt === null &&
          !card.draft &&
          card.column === "todo" &&
          card.threadIds.length === 0 &&
          blockersOf(card, byId).every((id) => !blockerHolds(byId.get(id), cards)),
      )
      // The board lists newest first; turned around, tasks planned together keep their plan order.
      .toReversed()
      .toSorted((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((card) => ({ cardId: card.id, title: card.title, executor: card.executor }))
  );
}

const required = <A>(value: A | undefined, name: string) =>
  value === undefined
    ? Effect.fail(
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `This action needs \`${name}\`.`,
        }),
      )
    : Effect.succeed(value);
const folderFailure = (error: ThreadFolderError) =>
  error.cause === undefined
    ? new OrchestratorMcpFailure({ code: "invalid_request", message: error.message })
    : unavailable();

const listFolders = Effect.fn("mcp.listThreadFolders")(function* () {
  yield* readCaller();
  const folders = yield* ThreadFolders.ThreadFolderService;
  return yield* folders.list().pipe(Effect.mapError(unavailable));
});

// "Parent / Child" as list shows a folder; spacing and case do not matter.
const normalizeFolderPath = (path: string) =>
  path
    .split("/")
    .map((part) => part.trim().toLowerCase())
    .join(" / ");

const writeFolders = Effect.fn("mcp.writeThreadFolders")(function* (input: {
  readonly action: "create" | "update" | "delete" | "move" | "reorder" | "nest" | "apply_rule";
  readonly beforeFolderId?: ThreadFolderId | null | undefined;
  readonly rule?: ThreadFolderRule | null | undefined;
  readonly autoFile?: boolean | undefined;
  readonly folderId?: ThreadFolderId | null | undefined;
  readonly folderPath?: string | undefined;
  readonly parentFolderId?: ThreadFolderId | null | undefined;
  readonly parentFolderPath?: string | undefined;
  readonly name?: string | undefined;
  readonly icon?: ProjectIconOverride | null | undefined;
  readonly threadIds?: ReadonlyArray<ThreadId> | undefined;
  readonly inferRules?: boolean;
}) {
  const { caller } = yield* readCaller();
  const folders = yield* ThreadFolders.ThreadFolderService;
  const byPath = (id: ThreadFolderId | null | undefined, path: string | undefined) =>
    id !== undefined || path === undefined
      ? Effect.succeed(id)
      : folders.list().pipe(
          Effect.mapError(unavailable),
          Effect.flatMap(({ folders: all }) => {
            const matches = all.filter(
              (folder) =>
                normalizeFolderPath(threadFolderPath(all, folder)) === normalizeFolderPath(path),
            );
            return matches.length === 1
              ? Effect.succeed(matches[0]!.id)
              : Effect.fail(
                  new OrchestratorMcpFailure({
                    code: "invalid_request",
                    message:
                      matches.length === 0
                        ? `No folder is at "${path}".`
                        : `Several folders are at "${path}". Use the folder id.`,
                  }),
                );
          }),
        );
  const targetFolderId = yield* byPath(input.folderId, input.folderPath);
  const parentFolderId = yield* byPath(input.parentFolderId, input.parentFolderPath);
  const folderId = () => required(targetFolderId ?? undefined, "folderId");
  let mutation: ThreadFolderMutation;
  switch (input.action) {
    case "create": {
      const crypto = yield* SecureRandom.SecureRandom;
      mutation = {
        type: "folder.create",
        folderId: ThreadFolderId.make(`folder:${yield* crypto.uuidV4().pipe(Effect.orDie)}`),
        name: yield* required(input.name, "name"),
        ...(input.icon === undefined ? {} : { icon: input.icon }),
        ...(input.rule === undefined ? {} : { rule: input.rule }),
        ...(input.autoFile === undefined ? {} : { autoFile: input.autoFile }),
        ...(input.threadIds === undefined || input.threadIds.length === 0
          ? {}
          : { threadIds: input.threadIds }),
        ...(parentFolderId == null ? {} : { parentFolderId }),
      };
      break;
    }
    case "nest":
      mutation = {
        type: "folder.nest",
        folderId: yield* folderId(),
        parentFolderId: yield* required(parentFolderId, "parentFolderId"),
      };
      break;
    case "update":
      if (
        input.name === undefined &&
        input.icon === undefined &&
        input.rule === undefined &&
        input.autoFile === undefined
      ) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "update needs `name`, `icon`, `rule`, or `autoFile`.",
        });
      }
      mutation = {
        type: "folder.update",
        folderId: yield* folderId(),
        ...(input.name === undefined ? {} : { name: input.name }),
        ...(input.icon === undefined ? {} : { icon: input.icon }),
        ...(input.rule === undefined ? {} : { rule: input.rule }),
        ...(input.autoFile === undefined ? {} : { autoFile: input.autoFile }),
      };
      break;
    case "reorder":
      mutation = {
        type: "folder.reorder",
        folderId: yield* folderId(),
        beforeFolderId: yield* required(input.beforeFolderId, "beforeFolderId"),
      };
      break;
    case "apply_rule":
      mutation = { type: "folder.applyRule", folderId: yield* folderId() };
      break;
    case "delete":
      mutation = { type: "folder.delete", folderId: yield* folderId() };
      break;
    case "move": {
      const threadIds =
        input.threadIds === undefined || input.threadIds.length === 0
          ? caller === undefined
            ? undefined
            : [caller.id]
          : input.threadIds;
      mutation = {
        type: "folder.move",
        threadIds: yield* required(threadIds, "threadIds"),
        folderId: yield* required(targetFolderId, "folderId"),
      };
      break;
    }
  }
  const result = yield* folders
    .mutate(mutation, { inferRules: input.inferRules ?? true })
    .pipe(Effect.mapError(folderFailure));
  return mutation.type === "folder.create"
    ? { folderId: mutation.folderId, folders: result.folders }
    : { folders: result.folders };
});

const writesThread = <P extends { readonly threadId?: ThreadId | undefined }, A, E, R>(
  handle: (params: P) => Effect.Effect<A, E, R>,
) => McpToolAccess.writesThreads((params: P) => [params.threadId], handle);

export const layer = McpToolAccess.toLayer(ThreadToolkit, {
  run_scheduled_task_now: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const scheduler = yield* ScheduledTasks.ScheduledTaskService;
      const { tasks } = yield* scheduler.list().pipe(Effect.mapError(unavailable));
      if (!tasks.some((task) => task.id === input.taskId))
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "The scheduled task was not found.",
        });
      const { task, threadId } = yield* scheduler
        .runNow({ id: input.taskId })
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
          ),
        );
      const scope = yield* McpInvocationContext.McpInvocationContext;
      return {
        taskId: task.id,
        threadId,
        ...(threadId === null
          ? {}
          : {
              link: McpInvocationContext.threadLinkFor(scope, threadId),
            }),
        lastRunStatus: task.lastRunStatus,
        lastRunError: task.lastRunError,
        runCount: task.runCount,
        nextRunAt: task.nextRunAt,
      };
    }),
  ),
  t3_thread_search: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const { caller } = yield* readCaller();
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const threadSearch = yield* ThreadSearch.ThreadSearch;
      const { matches } = yield* threadSearch
        .searchThreads({ ...input, projectId: input.projectId ?? caller?.projectId })
        .pipe(Effect.mapError(unavailable));
      return {
        currentThreadId: scope.thread?.threadId ?? null,
        matches: matches.map((match) => ({
          ...match,
          link: McpInvocationContext.threadLinkFor(scope, match.threadId, match.title),
        })),
      };
    }),
  ),
  t3_thread_transfer: McpToolAccess.either(
    (input) => input.action === "status",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const { projection } = yield* readThread(input.threadId, ["contextTransfers"]);
        return {
          transfers: projection.contextTransfers.map(
            ({ id, sourceThreadId, targetThreadId, status }) => ({
              id,
              sourceThreadId,
              targetThreadId,
              status,
            }),
          ),
        };
      }),
    ),
    McpToolAccess.writesThreads(
      (input) => [input.threadId, input.targetThreadId],
      (input) =>
        Effect.gen(function* () {
          const sourcePoint = input.sourcePoint ?? { type: "latest_stable" as const };
          const { threads, projection } = yield* readThread(input.threadId);
          const commandId = yield* newCommandId();
          if (input.action === "merge_back") {
            const targetThreadId = yield* required(input.targetThreadId, "targetThreadId");
            yield* readThread(targetThreadId);
            const result = yield* threads
              .dispatch({
                type: "thread.merge_back",
                commandId,
                sourceThreadId: projection.thread.id,
                targetThreadId,
                sourcePoint,
                createdBy: "agent",
                creationSource: "mcp",
              })
              .pipe(Effect.mapError(dispatchFailure));
            return { sequence: result.sequence, targetThreadId };
          }
          const targetThreadId = ThreadId.make(`${commandId}:fork`);
          const result = yield* threads
            .dispatch({
              type: "thread.fork",
              commandId,
              sourceThreadId: projection.thread.id,
              targetThreadId,
              sourcePoint,
              ...(input.title === undefined ? {} : { title: input.title }),
              createdBy: "agent",
              creationSource: "mcp",
            })
            .pipe(Effect.mapError(dispatchFailure));
          return { sequence: result.sequence, targetThreadId };
        }),
    ),
  ),
  t3_thread_configure: McpToolAccess.either(
    (input) => input.modelSelection === undefined,
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const {
          projection: { thread },
        } = yield* readThread(input.threadId);
        return {
          threadId: thread.id,
          modelSelection: thread.modelSelection,
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
        };
      }),
    ),
    writesThread((input) =>
      Effect.gen(function* () {
        const modelSelection = yield* required(input.modelSelection, "modelSelection");
        const {
          threads,
          projection: { thread },
        } = yield* readThread(input.threadId);
        const providers = yield* (yield* ProviderRegistry.ProviderRegistry).getProviders;
        yield* refuseAgentModePick({
          callerRuntimeMode: (yield* readCaller()).limits.runtimeMode,
          picked: modelSelection.options,
          descriptors: providerOptionDescriptors(
            providers.find((provider) => provider.instanceId === modelSelection.instanceId),
          ),
          held:
            thread.modelSelection.instanceId === modelSelection.instanceId
              ? thread.modelSelection.options
              : undefined,
        });
        const type = modelSelectionCommandType(thread.providerInstanceId, modelSelection);
        const result = yield* threads
          .dispatch({ type, threadId: thread.id, commandId: yield* newCommandId(), modelSelection })
          .pipe(Effect.mapError(dispatchFailure));
        return { sequence: result.sequence };
      }),
    ),
  ),
  t3_pending_request: McpToolAccess.either(
    (input) => input.action !== "respond",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        if (input.action === "list") {
          const { projection } = yield* readThread(input.threadId, ["runtimeRequests"]);
          return {
            requestIds: projection.runtimeRequests
              .filter((request) => request.kind === "user_input" && request.status === "pending")
              .map((request) => request.id),
          };
        }
        const requestId = yield* required(input.requestId, "requestId");
        const { item } = yield* readQuestion({ threadId: input.threadId, requestId });
        return { requestId, questions: item.questions };
      }),
    ),
    writesThread((input) =>
      Effect.gen(function* () {
        const requestId = yield* required(input.requestId, "requestId");
        const answers = yield* required(input.answers, "answers");
        const { threads, projection } = yield* readQuestion({
          threadId: input.threadId,
          requestId,
        });
        const result = yield* threads
          .dispatch({
            type: "runtime-request.respond",
            threadId: projection.thread.id,
            commandId: yield* newCommandId(),
            requestId,
            answers,
          })
          .pipe(Effect.mapError(dispatchFailure));
        return { sequence: result.sequence };
      }),
    ),
  ),
  t3_submit_output: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { scope, threads } = yield* readCaller();
      if (scope.thread === undefined) return yield* unavailable();
      return yield* threads
        .submitRunOutput({
          threadId: scope.thread.threadId,
          commandId: yield* newCommandId(),
          json: input.json,
        })
        .pipe(
          Effect.mapError((error) =>
            error._tag === "ThreadManagementRunOutputRejectedError"
              ? new OrchestratorMcpFailure({
                  code: "invalid_request",
                  // The agent wrote the value, so it is told what in it did not fit.
                  message:
                    error.cause instanceof Error
                      ? `${error.message}\n${error.cause.message.slice(0, 2000)}`
                      : error.message,
                })
              : unavailable(),
          ),
        );
    }),
  ),
  t3_queue: McpToolAccess.either(
    (input) => input.action === "list" || input.action === "read",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const { threads, projection: queued } = yield* readThread(input.threadId, ["runs"], {
          runStatuses: ["queued"],
        });
        const messages = yield* threads
          .getMessagesById(
            queued.thread.id,
            queued.runs.map((run) => run.userMessageId),
          )
          .pipe(Effect.mapError(unavailable));
        const projection = { runs: queued.runs, messages: [...messages.values()] };
        if (input.action === "list") {
          const runs = queuedRunsInDeliveryOrder(projection);
          const cursor = input.cursor ?? 0;
          const end = cursor + (input.limit ?? 20);
          return {
            items: runs.slice(cursor, end).flatMap((run) => {
              const entry = queueEntry(projection, run.id, 1000);
              return entry === undefined ? [] : [entry];
            }),
            nextCursor: end < runs.length ? end : null,
          };
        }
        const queuedRunId = yield* required(input.queuedRunId, "queuedRunId");
        return (
          queueEntry(projection, queuedRunId, 16000) ??
          (yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "The queued message was not found.",
          }))
        );
      }),
    ),
    writesThread((input) =>
      Effect.gen(function* () {
        const runId = yield* required(input.queuedRunId, "queuedRunId");
        switch (input.action) {
          case "edit": {
            const text = yield* required(input.text, "text");
            const { threads, projection } = yield* readThread(input.threadId);
            // An agent must not turn a person's queued message into a provider sign-out.
            const command = yield* ThreadMessageIntake.withQueuedAttachmentsOnSignOutText({
              type: "queued-run.edit",
              commandId: yield* newCommandId(),
              threadId: projection.thread.id,
              runId,
              text,
            }).pipe(
              Effect.mapError((error) =>
                error._tag === "EnvironmentAuthorizationError"
                  ? new OrchestratorMcpFailure({
                      code: "invalid_request",
                      message: "A queued message cannot be edited into a provider sign-out.",
                    })
                  : dispatchFailure(error),
              ),
            );
            const result = yield* threads.dispatch(command).pipe(Effect.mapError(dispatchFailure));
            return { sequence: result.sequence };
          }
          case "reorder": {
            const beforeRunId = yield* required(input.beforeRunId, "beforeRunId");
            return yield* dispatch(input.threadId, (common) => ({
              ...common,
              type: "queued-run.reorder",
              runId,
              beforeRunId,
            }));
          }
          case "promote_to_steer": {
            const targetRunId = yield* required(input.targetRunId, "targetRunId");
            return yield* dispatch(input.threadId, (common) => ({
              ...common,
              type: "queued-message.promote-to-steer",
              queuedRunId: runId,
              targetRunId,
            }));
          }
          default:
            return yield* dispatch(input.threadId, (common) => ({
              ...common,
              type: "queued-run.cancel",
              runId,
            }));
        }
      }),
    ),
  ),
  t3_thread_folder: McpToolAccess.either(
    (input) => input.action === "list",
    McpToolAccess.reads(() => listFolders()),
    McpToolAccess.either(
      // A rule reaches threads the caller never named, so only rule-free creates are thread writes.
      (input) => input.action === "move" || (input.action === "create" && input.rule == null),
      McpToolAccess.writesThreads(
        (input) => input.threadIds ?? [undefined],
        // A rule a folder's name implies still reaches unnamed threads, so these writes infer none.
        (input) =>
          writeFolders({
            ...input,
            action: input.action === "move" ? "move" : "create",
            inferRules: false,
          }),
      ),
      McpToolAccess.writes(
        (input) =>
          writeFolders({
            ...input,
            action:
              input.action === "create" ||
              input.action === "delete" ||
              input.action === "reorder" ||
              input.action === "nest" ||
              input.action === "apply_rule"
                ? input.action
                : "update",
          }),
        { refusal: "change this environment's sidebar folders" },
      ),
    ),
  ),
  // The task belongs to the calling thread, so it is a write to that thread alone.
  suggest_task: McpToolAccess.writesThreads(
    () => [undefined],
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        if (scope.thread === undefined) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message:
              "suggest_task works inside a thread: it offers the task to that thread's user.",
          });
        }
        const sideTasks = yield* ThreadSideTasks.ThreadSideTaskService;
        const random = yield* SecureRandom.SecureRandom;
        const { task, pending } = yield* sideTasks
          .suggest({
            taskId: ThreadSideTaskId.make(`side-task:${yield* random.uuidV4()}`),
            threadId: scope.thread.threadId,
            title: input.title,
            prompt: input.prompt,
            reason: input.reason ?? null,
          })
          .pipe(
            Effect.mapError(
              (error) =>
                new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
            ),
          );
        return { taskId: task.id, pending };
      }),
  ),
  // The card is the user's; the thread is only its source, so it writes the calling thread alone.
  board_add_card: McpToolAccess.writesThreads(
    () => [undefined],
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        if (scope.thread === undefined) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message:
              "board_add_card works inside a thread: the card goes in that thread's project.",
          });
        }
        const { projection } = yield* readThread(scope.thread.threadId);
        const board = yield* Board.BoardService;
        const random = yield* SecureRandom.SecureRandom;
        const cardId = BoardCardId.make(`card:${yield* random.uuidV4()}`);
        const boardFailure = (error: { readonly message: string }) =>
          new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });
        // The thread's first card links it by default; later ones leave it on that first card.
        const attach =
          input.attach ??
          (yield* board
            .cardForThread(scope.thread.threadId)
            .pipe(Effect.mapError(boardFailure))) === null;
        yield* board
          .mutate({
            type: "card.create",
            cardId,
            title: input.title,
            ...(input.details === undefined ? {} : { details: input.details }),
            ...(input.dueDate === undefined ? {} : { dueDate: input.dueDate }),
            ...(input.column === undefined ? {} : { column: input.column }),
            projectId: projection.thread.projectId,
            ...(attach ? { threadIds: [scope.thread.threadId] } : {}),
          })
          .pipe(Effect.mapError(boardFailure));
        return { cardId, attached: attach };
      }),
  ),
  board_propose_plan: McpToolAccess.writesThreads(
    () => [undefined],
    (input) =>
      Effect.gen(function* () {
        const { threadId, board } = yield* boardThread("board_propose_plan");
        yield* refuseSideChat(threadId, "board_propose_plan");
        const named = input.tasks.map((task) => task.title.trim().toLowerCase());
        const twice = input.tasks.find(
          (task, index) => named.indexOf(named[index] ?? "") !== index,
        );
        if (twice !== undefined) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `Two tasks of this plan are both called “${twice.title}”. Make them one task, or name them apart.`,
          });
        }
        const crowded = input.tasks.find((task) => (task.steps ?? []).length > MAX_AGENT_STEPS);
        if (crowded !== undefined) {
          return yield* tooManySteps(crowded.title, (crowded.steps ?? []).length);
        }
        const misplanned = planShapeProblem(input.tasks);
        if (misplanned !== null) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: misplanned,
          });
        }
        let requirementId = input.requirementId ?? (yield* requirementOf(threadId));
        let draft: boolean;
        if (requirementId === null) {
          if (input.revise === true) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message:
                "That plan no longer waits for the user: they confirmed or turned it down. Tell the user before planning again.",
            });
          }
          if (input.title === undefined) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message:
                "This thread is on no board card. Pass `title` for a new requirement card, or `requirementId`.",
            });
          }
          const { projection } = yield* readThread(threadId);
          // A plan for new work waits for the user to take it.
          requirementId = yield* board
            .createDraftRequirement({
              title: input.title,
              projectId: projection.thread.projectId,
              threadId,
            })
            .pipe(Effect.mapError(boardFailure));
          draft = true;
        } else {
          // Tasks join a requirement already under way; splitting a lone card waits for the user.
          const { cards } = yield* board.list().pipe(Effect.mapError(boardFailure));
          const twin = sameTask(
            cards,
            requirementId,
            input.tasks.map((task) => task.title),
          );
          if (twin !== undefined) return yield* duplicateTask(twin);
          const target = cards.find((card) => card.id === requirementId);
          const pending = cards.some((card) => card.parentCardId === requirementId && card.draft);
          draft =
            target?.draft === true ||
            // A revision of a plan that still waits stays a plan.
            (input.revise === true && pending) ||
            !cards.some(
              (card) =>
                card.parentCardId === requirementId && card.archivedAt === null && !card.draft,
            );
        }
        const ids = yield* board
          .addTasks({
            requirementId,
            tasks: input.tasks,
            draft,
            // A plan takes the place of the one before it; a revision needs one to replace.
            replaceDrafts: input.revise === true ? "required" : draft,
          })
          .pipe(Effect.mapError(boardFailure));
        // The thread that plans a requirement is its own thread, where its tasks are done.
        const planned = (yield* board.list().pipe(Effect.mapError(boardFailure))).cards.find(
          (card) => card.id === requirementId,
        );
        if (planned !== undefined && planned.homeThreadId === null) {
          yield* board
            .mutate({ type: "card.update", cardId: requirementId, homeThreadId: threadId })
            .pipe(Effect.mapError(boardFailure));
        }
        return {
          requirementId,
          draft,
          tasks: input.tasks.map((task, index) => ({
            ref: task.ref,
            cardId: ids[index] as BoardCardId,
          })),
        };
      }),
  ),
  board_add_task: McpToolAccess.writesThreads(
    () => [undefined],
    (input) =>
      Effect.gen(function* () {
        const { threadId, board } = yield* boardThread("board_add_task");
        const requirementId = input.requirementId ?? (yield* requirementOf(threadId));
        if (requirementId === null) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message:
              "This thread is on no board card. Use board_propose_plan to make a requirement, or pass `requirementId`.",
          });
        }
        // A lone card asked for one more step becomes a requirement: the work so far is its first
        // task, and the new one follows it.
        const { cards } = yield* board.list().pipe(Effect.mapError(boardFailure));
        const twin = sameTask(cards, requirementId, [input.title]);
        if (twin !== undefined) return yield* duplicateTask(twin);
        const target = cards.find((card) => card.id === requirementId);
        const lone =
          target !== undefined &&
          target.parentCardId === null &&
          !target.draft &&
          !cards.some(
            (card) =>
              card.parentCardId === requirementId && card.archivedAt === null && !card.draft,
          );
        // A lone card's work becomes its first task under the card's own title.
        if (
          lone &&
          target !== undefined &&
          target.title.trim().toLowerCase() === input.title.trim().toLowerCase()
        ) {
          return yield* duplicateTask(target);
        }
        const firstTaskId = lone
          ? yield* board.upgradeToRequirement(requirementId).pipe(Effect.mapError(boardFailure))
          : null;
        // Found while working on a task: by default the task's waiting followers also wait for it.
        const working = yield* workingCardOf(threadId);
        const origin =
          firstTaskId ??
          (working !== null && working.parentCardId === requirementId ? working.id : null);
        const followers =
          input.blocks !== undefined || origin === null
            ? (input.blocks ?? [])
            : cards
                .filter(
                  (card) =>
                    card.blockedBy.includes(origin) &&
                    card.column === "todo" &&
                    card.threadIds.length === 0 &&
                    card.archivedAt === null,
                )
                .map((card) => card.id);
        const [cardId] = yield* board
          .addTasks({
            requirementId,
            addedBy: "agent",
            originCardId: origin,
            tasks: [
              {
                title: input.title,
                details: input.details,
                acceptance: input.acceptance,
                executor: input.executor,
                waitsOn:
                  firstTaskId === null
                    ? input.waitsOn
                    : [firstTaskId, ...(input.waitsOn ?? []).filter((id) => id !== firstTaskId)],
                blocks: followers.length === 0 ? input.blocks : followers,
              },
            ],
          })
          .pipe(Effect.mapError(boardFailure));
        return {
          cardId: cardId as BoardCardId,
          requirementId,
          ...(firstTaskId === null ? {} : { firstTaskId }),
        };
      }),
  ),
  board_start_task: McpToolAccess.writesThreads(
    () => [undefined],
    (input) =>
      Effect.gen(function* () {
        const { threadId, board } = yield* boardThread("board_start_task");
        yield* refuseSideChat(threadId, "board_start_task");
        let cardId = input.cardId ?? null;
        if (cardId === null) {
          const requirementId = yield* requirementOf(threadId);
          const { cards } = yield* board.list().pipe(Effect.mapError(boardFailure));
          cardId =
            requirementId === null
              ? null
              : (readyTasks(cards, requirementId).find((task) => task.executor === "agent")
                  ?.cardId ?? null);
          if (cardId === null) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message:
                requirementId === null
                  ? "This thread is on no board card; pass `cardId`."
                  : "No agent task of this requirement is ready to start.",
            });
          }
        }
        const { cards } = yield* board
          .startTask({ cardId, threadId })
          .pipe(Effect.mapError(boardFailure));
        const brief = yield* board.taskPrompt(cardId).pipe(Effect.mapError(boardFailure));
        const title = cards.find((card) => card.id === cardId)?.title ?? "";
        return { cardId, title, brief };
      }),
  ),
  board_set_steps: McpToolAccess.writesThreads(
    () => [undefined],
    (input) =>
      Effect.gen(function* () {
        const { threadId, board } = yield* boardThread("board_set_steps");
        yield* refuseSideChat(threadId, "board_set_steps");
        // Finished steps are history and may run long; what is still to do stays a few stages.
        const open = input.steps.filter((step) => step.status !== "done").length;
        if (open > MAX_AGENT_STEPS) return yield* tooManySteps(null, open);
        const card =
          input.cardId === undefined
            ? yield* board.cardForThread(threadId).pipe(Effect.mapError(boardFailure))
            : null;
        const cardId = input.cardId ?? card?.id ?? null;
        if (cardId === null) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "This thread is on no board card; pass `cardId`.",
          });
        }
        // Only the task this thread works on: steps are its own account of its work.
        if (card === null) {
          const { cards } = yield* board.list().pipe(Effect.mapError(boardFailure));
          if (!cards.some((entry) => entry.id === cardId && entry.threadIds.includes(threadId))) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "Set steps on the task this thread works on.",
            });
          }
        }
        const steps = yield* board
          .setSteps(cardId, input.steps)
          .pipe(Effect.mapError(boardFailure));
        return { cardId, steps };
      }),
  ),
  board_find_cards: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const board = yield* Board.BoardService;
      const { cards } = yield* board.list().pipe(Effect.mapError(boardFailure));
      const query = input.query?.trim().toLowerCase() ?? "";
      const archived = input.archived === true;
      const found = cards
        .filter(
          (card) =>
            (card.archivedAt !== null) === archived &&
            (query === "" || card.title.toLowerCase().includes(query)) &&
            (input.requirementId === undefined ||
              card.parentCardId === input.requirementId ||
              card.partOfCardId === input.requirementId),
        )
        .slice(0, input.limit ?? 30);
      return {
        cards: found.map((card) => ({
          cardId: card.id,
          title: card.title,
          column: card.column,
          requirementId: card.parentCardId,
          partOfCardId: card.partOfCardId,
          executor: card.executor,
          archived: card.archivedAt !== null,
          draft: card.draft,
          tasks: cards.filter((task) => task.parentCardId === card.id && task.archivedAt === null)
            .length,
          waitsOn: card.blockedBy,
        })),
      };
    }),
  ),
  board_update_card: McpToolAccess.writesThreads(
    () => [undefined],
    (input) =>
      Effect.gen(function* () {
        const { threadId, board } = yield* boardThread("board_update_card");
        const card = yield* targetCard(threadId, input.cardId);
        const fields = {
          ...(input.title === undefined ? {} : { title: input.title }),
          ...(input.details === undefined ? {} : { details: input.details }),
          ...(input.acceptance === undefined ? {} : { acceptance: input.acceptance }),
          ...(input.dueDate === undefined ? {} : { dueDate: input.dueDate }),
          ...(input.startDate === undefined ? {} : { startDate: input.startDate }),
          ...(input.executor === undefined ? {} : { executor: input.executor }),
        };
        if (Object.keys(fields).length > 0) {
          yield* board
            .mutate({ type: "card.update", cardId: card.id, ...fields })
            .pipe(Effect.mapError(boardFailure));
        }
        const removed = new Set<string>(input.removeWaitsOn ?? []);
        const waitsOn = [
          ...new Set([
            ...card.blockedBy.filter((id) => !removed.has(id)),
            ...(input.addWaitsOn ?? []),
          ]),
        ];
        if (
          waitsOn.length !== card.blockedBy.length ||
          waitsOn.some((id) => !card.blockedBy.includes(id))
        ) {
          yield* board
            .mutate({ type: "card.setDeps", cardId: card.id, blockedBy: waitsOn })
            .pipe(Effect.mapError(boardFailure));
        }
        return { cardId: card.id, title: input.title ?? card.title, waitsOn };
      }),
  ),
  board_card_action: McpToolAccess.writesThreads(
    () => [undefined],
    (input) =>
      Effect.gen(function* () {
        const { threadId, board } = yield* boardThread("board_card_action");
        const card = yield* targetCard(threadId, input.cardId);
        const { cards } = yield* board.list().pipe(Effect.mapError(boardFailure));
        const liveTasks = cards.filter(
          (task) => task.parentCardId === card.id && task.archivedAt === null,
        ).length;
        const after = (result: { readonly cards: ReadonlyArray<BoardCard> }) =>
          result.cards.find((entry) => entry.id === card.id);
        switch (input.action) {
          case "move": {
            if (input.column === undefined) {
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: "`move` needs `column`: todo, doing or review.",
              });
            }
            const result = yield* board
              .mutate({ type: "card.move", cardId: card.id, column: input.column })
              .pipe(Effect.mapError(boardFailure));
            return {
              cardId: card.id,
              column: after(result)?.column ?? input.column,
              archived: false,
              removed: false,
              alongWith: 0,
            };
          }
          case "send_back": {
            const note = input.note?.trim() ?? "";
            const result = yield* board
              .mutate({ type: "card.sendBack", cardId: card.id, note })
              .pipe(Effect.mapError(boardFailure));
            const target = after(result)?.threadIds.at(-1);
            let noteSent = false;
            if (note.length > 0 && target !== undefined) {
              const { threads } = yield* readCaller();
              const shell = yield* threads
                .getThreadShell(target)
                .pipe(Effect.orElseSucceed(() => null));
              if (shell !== null) {
                const commandId = yield* newCommandId();
                noteSent = yield* threads
                  .sendToThread({
                    projectId: shell.projectId,
                    commandId,
                    threadId: target,
                    messageId: MessageId.make(`message:board-send-back:${commandId}`),
                    text: note,
                    attachments: [],
                    mode: "queue",
                    createdBy: "agent",
                    creationSource: "mcp",
                  })
                  .pipe(
                    Effect.as(true),
                    Effect.orElseSucceed(() => false),
                  );
              }
            }
            return {
              cardId: card.id,
              column: after(result)?.column ?? null,
              archived: false,
              removed: false,
              alongWith: 0,
              noteSent,
            };
          }
          case "delete": {
            // A planned task never confirmed holds no work: it goes outright.
            if (card.draft && card.parentCardId !== null) {
              yield* board
                .mutate({ type: "card.delete", cardId: card.id })
                .pipe(Effect.mapError(boardFailure));
              return {
                cardId: card.id,
                column: null,
                archived: false,
                removed: true,
                alongWith: 0,
              };
            }
            yield* board
              .mutate({ type: "card.archive", cardId: card.id })
              .pipe(Effect.mapError(boardFailure));
            return {
              cardId: card.id,
              column: card.column,
              archived: true,
              removed: false,
              alongWith: card.archivedAt === null ? liveTasks : 0,
            };
          }
          case "restore": {
            const result = yield* board
              .mutate({ type: "card.restore", cardId: card.id })
              .pipe(Effect.mapError(boardFailure));
            const back = result.cards.filter(
              (task) => task.parentCardId === card.id && task.archivedAt === null,
            ).length;
            return {
              cardId: card.id,
              column: after(result)?.column ?? card.column,
              archived: false,
              removed: false,
              alongWith: Math.max(0, back - liveTasks),
            };
          }
        }
      }),
  ),
  board_delete_permanently: McpToolAccess.writesThreads(
    () => [undefined],
    (input) =>
      Effect.gen(function* () {
        const { threadId, board } = yield* boardThread("board_delete_permanently");
        const card = yield* targetCard(threadId, input.cardId);
        if (card.archivedAt === null && !card.draft) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `“${card.title}” is not archived. Delete it with board_card_action first; it can then be deleted for good from the archive.`,
          });
        }
        const { cards } = yield* board.list().pipe(Effect.mapError(boardFailure));
        const tasks = cards.filter((task) => task.parentCardId === card.id).length;
        yield* board
          .mutate({ type: "card.delete", cardId: card.id })
          .pipe(Effect.mapError(boardFailure));
        return { cardId: card.id, deleted: 1 + tasks };
      }),
  ),
  board_complete_task: McpToolAccess.writesThreads(
    () => [undefined],
    (input) =>
      Effect.gen(function* () {
        const { threadId, board } = yield* boardThread("board_complete_task");
        yield* refuseSideChat(threadId, "board_complete_task");
        const card =
          input.cardId === undefined
            ? yield* board.cardForThread(threadId).pipe(Effect.mapError(boardFailure))
            : null;
        const cardId = input.cardId ?? card?.id ?? null;
        if (cardId === null) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "This thread is on no board card; pass `cardId`.",
          });
        }
        const before = yield* board.list().pipe(Effect.mapError(boardFailure));
        if (
          before.cards.some((entry) => entry.parentCardId === cardId && entry.archivedAt === null)
        ) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "That card is a requirement; the user accepts it. Complete its tasks instead.",
          });
        }
        // What the work left behind, read from its checkout rather than taken on the agent's word.
        const cwd = yield* threadWorkspaceRoot(threadId);
        const task = before.cards.find((entry) => entry.id === cardId);
        const requirementOfTask =
          task === undefined || task.parentCardId === null
            ? undefined
            : before.cards.find((entry) => entry.id === task.parentCardId);
        // Tasks after this one start in new worktrees from what is committed, the moment this
        // one is done; uncommitted work would be missing from all of them.
        const feedsWorktrees =
          requirementOfTask?.taskWorkspace === "worktree" &&
          before.cards.some(
            (entry) =>
              entry.archivedAt === null &&
              entry.column !== "done" &&
              entry.blockedBy.includes(cardId),
          );
        if (feedsWorktrees && input.leaveUncommitted !== true) {
          const dirty = yield* uncommittedFiles(cwd);
          if (dirty.length > 0) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: `This checkout has uncommitted changes (${dirty.join(", ")}). The tasks after this one start from the committed branch and would not see them. Commit this task's work, then call board_complete_task again. If those changes are not this task's work, pass leaveUncommitted: true.`,
            });
          }
        }
        const startedAt = task?.startedAt ?? null;
        const git = yield* collectGitFacts({ cwd, startedAt });
        const outputs = yield* checkOutputs(input.outputs ?? [], cwd);
        const { cards } = yield* board
          .complete({
            cardId,
            author: "agent",
            threadId,
            summary: {
              headline: input.headline,
              did: input.did,
              ...(input.decisions === undefined ? {} : { decisions: input.decisions }),
              ...(input.rejected === undefined ? {} : { rejected: input.rejected }),
              ...(input.openItems === undefined ? {} : { openItems: input.openItems }),
            },
            outputs,
            git,
          })
          .pipe(Effect.mapError(boardFailure));
        const done = cards.find((entry) => entry.id === cardId);
        const requirementId = done?.parentCardId ?? null;
        const requirement = cards.find((entry) => entry.id === requirementId);
        return {
          cardId,
          ready: requirementId === null ? [] : readyTasks(cards, requirementId),
          autoAdvance: requirement?.autoAdvance ?? false,
          ...(outputs.some((output) => !output.exists)
            ? {
                missingOutputs: outputs
                  .filter((output) => !output.exists)
                  .map((output) => output.path),
              }
            : {}),
        };
      }),
  ),
  t3_thread_organize: writesThread((input) =>
    Effect.gen(function* () {
      const { threads, projection, caller } = yield* readThread(input.threadId);
      const common = { commandId: yield* newCommandId(), threadId: projection.thread.id };
      if (input.action === "settle") {
        return yield* threads
          .settleThread({ ...common, byOwnAgent: caller?.id === projection.thread.id })
          .pipe(Effect.mapError(dispatchFailure));
      }
      let command: OrchestrationV2Command;
      switch (input.action) {
        case "snooze":
          if (input.snoozedUntil === undefined) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "snooze requires snoozedUntil.",
            });
          }
          command = { ...common, type: "thread.snooze", snoozedUntil: input.snoozedUntil };
          break;
        case "unsnooze":
        case "unsettle":
          command = { ...common, type: `thread.${input.action}`, reason: "user" };
          break;
        case "mark_unread":
          command = { ...common, type: "thread.mark-unread" };
          break;
        case "pin": {
          // Always send a key, as the client does: the reducer ignores it for a
          // thread that is already pinned, and a projection read before this
          // command can be stale if an unpin commits in between.
          const orderKey = yield* topOfPinnedRunKey(threads);
          command = { ...common, type: "thread.pin", ...(orderKey ? { orderKey } : {}) };
          break;
        }
        default:
          command = { ...common, type: `thread.${input.action}` };
      }
      const result = yield* threads.dispatch(command).pipe(Effect.mapError(dispatchFailure));
      return { sequence: result.sequence };
    }),
  ),
});
