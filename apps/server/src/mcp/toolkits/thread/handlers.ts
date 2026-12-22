import { graphemeSegmenter } from "../../../utils/graphemePrefix.ts";

import {
  type CommandId,
  isRuntimeModeAbove,
  type ProjectId,
  type ProviderUserInputAnswers,
  type RuntimeRequestId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
  type RunId,
  OrchestratorMcpFailure,
  type OrchestrationV2Command,
} from "@t3tools/contracts";
import { INDEFINITE_SNOOZE_UNTIL } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { modelSelectionCommandType } from "@t3tools/shared/model";
import { topOfPinnedRunOrderKey } from "@t3tools/shared/pinOrderKey";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { assertNotLinked } from "../../linkOrigin.ts";
import {
  assertFullAccess,
  dispatchFailure,
  newCommandId,
  readCaller,
  readThread,
  requireOptionalService,
  resolveProjectId,
  unavailable,
} from "../../threadAccess.ts";
import {
  providerOptionDescriptors,
  refuseAgentModePick,
  resolveInteractionMode,
  resolveRuntimeMode,
} from "../../delegatedTaskModes.ts";
import { firstLineTitle } from "../../firstLineTitle.ts";
import * as CheckpointDiffQuery from "../../../checkpointing/CheckpointDiffQuery.ts";
import { threadHasUnfinishedWork } from "../../../orchestration-v2/Orchestrator.ts";
import * as NativeChildWorkQuery from "../../../orchestration-v2/NativeChildWorkQuery.ts";
import * as AgentSessionImporter from "../../../project/AgentSessionImporter.ts";
import * as AgentSessionScanner from "../../../project/AgentSessionScanner.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ThreadWorkspaceService from "../../../project/ThreadWorkspaceService.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ReviewService from "../../../review/ReviewService.ts";
import type * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadMessageIntake from "../../../orchestration-v2/ThreadMessageIntake.ts";
import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import * as ScheduledTasks from "../../../scheduledTasks/ScheduledTaskService.ts";
import { queuedRunsInDeliveryOrder } from "../../../orchestration-v2/QueuedRunOrder.ts";
import { rejectionText } from "../../../orchestration-v2/runOutput.ts";
import * as KnownWorkspaces from "../../../workspace/KnownWorkspaces.ts";
import * as TaskFolders from "../../../workspace/TaskFolders.ts";
import { ThreadToolkit } from "./tools.ts";

const MARK = /^\p{M}/u;

// Keep whole grapheme clusters within the code point limit so a flag or joined emoji is never cut.
function cutQueuedText(text: string, limit: number) {
  const starts: number[] = [];
  let count = 0;
  for (const { index, segment } of graphemeSegmenter().segment(text)) {
    count += Array.from(segment).length;
    if (count > limit) {
      // Segmenter splits some dependent vowel signs (Myanmar ါ) off their letter; drop the letter too.
      let end = index;
      while (end > 0 && MARK.test(text.slice(end, end + 2))) end = starts.pop() ?? 0;
      return { text: text.slice(0, end), truncated: true };
    }
    starts.push(index);
  }
  return { text, truncated: false };
}

export function queueEntry(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  runId: RunId,
  limit: number,
) {
  const run = projection.runs.find((run) => run.id === runId && run.status === "queued");
  const message = projection.messages.find((message) => message.id === run?.userMessageId);
  if (run === undefined || message === undefined) return undefined;
  return { queuedRunId: run.id, ...cutQueuedText(message.text, limit) };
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

const decodeQuotedQuestionId = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.String));

function unwrapQuotedQuestionId(key: string, questionIds: ReadonlySet<string>): string | undefined {
  if (key.length < 2 || !key.startsWith('"') || !key.endsWith('"')) return undefined;
  const parsed = decodeQuotedQuestionId(key);
  if (Option.isSome(parsed) && questionIds.has(parsed.value)) {
    return parsed.value;
  }
  const stripped = key.slice(1, -1);
  return questionIds.has(stripped) ? stripped : undefined;
}

/**
 * Some MCP tool-call harnesses (such as Antigravity/Gemini) wrap non-identifier object keys
 * like `"0"` or full-sentence question IDs in literal double quotes (`"\"0\""`).
 * When a key does not match a pending question ID directly, unwrap one pair of quotes if doing so
 * unambiguously matches a question ID not already answered directly.
 */
export function normalizeAnswerKeys(
  answers: ProviderUserInputAnswers,
  questionIds: ReadonlySet<string>,
): ProviderUserInputAnswers {
  const remapped = new Map<string, string>();
  const targetCounts = new Map<string, number>();

  for (const key of Object.keys(answers)) {
    if (questionIds.has(key)) continue;
    const unwrapped = unwrapQuotedQuestionId(key, questionIds);
    if (unwrapped === undefined || Object.hasOwn(answers, unwrapped)) continue;
    remapped.set(key, unwrapped);
    targetCounts.set(unwrapped, (targetCounts.get(unwrapped) ?? 0) + 1);
  }

  if (remapped.size === 0) return answers;

  let changed = false;
  const normalized = Object.fromEntries(
    Object.entries(answers).map(([key, value]) => {
      const target = remapped.get(key);
      if (target !== undefined && targetCounts.get(target) === 1) {
        changed = true;
        return [target, value] as const;
      }
      return [key, value] as const;
    }),
  );
  return changed ? normalized : answers;
}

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
const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const required = <A>(value: A | undefined, name: string) =>
  value === undefined
    ? Effect.fail(invalid(`This action needs \`${name}\`.`))
    : Effect.succeed(value);

const MAX_DIFF_TEXT_CHARS = 100_000;
const boundText = (value: string) =>
  value.length <= MAX_DIFF_TEXT_CHARS
    ? { text: value, truncated: false }
    : { text: value.slice(0, MAX_DIFF_TEXT_CHARS), truncated: true };

const resolveWorkspaceCwd = Effect.fn("mcp.thread.resolveWorkspaceCwd")(function* (input: {
  readonly threadId?: ThreadId | undefined;
  readonly projectId?: ProjectId | undefined;
}) {
  if (input.threadId !== undefined) {
    const { projection } = yield* readThread(input.threadId);
    if (projection.thread.worktreePath !== null) {
      return projection.thread.worktreePath;
    }
    const projects = yield* requireOptionalService(ProjectService.ProjectService, "ProjectService");
    const project = yield* projects
      .getById(projection.thread.projectId)
      .pipe(Effect.mapError(unavailable));
    if (Option.isNone(project)) return yield* invalid("Project not found.");
    return project.value.workspaceRoot;
  }
  const caller = yield* readCaller();
  const projectId = yield* resolveProjectId(caller, input.projectId);
  if (input.projectId === undefined && caller.caller?.worktreePath != null) {
    return caller.caller.worktreePath;
  }
  const projects = yield* requireOptionalService(ProjectService.ProjectService, "ProjectService");
  const project = yield* projects.getById(projectId).pipe(Effect.mapError(unavailable));
  if (Option.isNone(project)) return yield* invalid("Project not found.");
  return project.value.workspaceRoot;
});

const writesThread = <P extends { readonly threadId?: ThreadId | undefined }, A, E, R>(
  handle: (params: P) => Effect.Effect<A, E, R>,
) => McpToolAccess.writesThreads((params: P) => [params.threadId], handle);

// The tool is hidden while the setting is off. A call that still arrives is refused here too.
const threadGroupsOn = McpInvocationContext.McpInvocationContext.pipe(
  Effect.flatMap((scope) =>
    scope.threadGroups === true
      ? Effect.void
      : Effect.fail(
          new OrchestratorMcpFailure({
            code: "capability_denied",
            message:
              "Thread groups is off on this machine. The user can turn it on in its Settings → Labs.",
          }),
        ),
  ),
);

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
        lastRunStatus:
          task.lastRunStatus === "succeeded" && (task.lastRunQueued || task.lastRunInProgress)
            ? "running"
            : task.lastRunStatus,
        ...(task.lastRunQueued ? { lastRunQueued: true } : {}),
        lastRunError: task.lastRunError,
        runCount: task.runCount,
        nextRunAt: task.nextRunAt,
      };
    }),
  ),
  mn_thread_search: McpToolAccess.readsHistory((input) =>
    Effect.gen(function* () {
      const { caller } = yield* readCaller();
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const threadSearch = yield* ThreadSearch.ThreadSearch;
      const projectId =
        input.allProjects === true ? undefined : (input.projectId ?? caller?.projectId);
      const { matches, hasMore } = yield* threadSearch
        .searchThreads({
          ...input,
          projectId,
          ...(input.includeArchived === undefined
            ? {}
            : { includeArchived: input.includeArchived }),
          ...(input.allProjects === undefined ? {} : { allProjects: input.allProjects }),
        })
        .pipe(Effect.mapError(unavailable));
      return {
        currentThreadId: scope.thread?.threadId ?? null,
        matches: matches.map(({ turnItemId, ...match }) => ({
          ...match,
          ...(turnItemId === undefined ? {} : { itemId: turnItemId }),
          link: McpInvocationContext.threadLinkFor(scope, match.threadId, match.title),
        })),
        ...(hasMore ? { hasMore } : {}),
      };
    }),
  ),
  mn_thread_transfer: McpToolAccess.either(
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
          const title = firstLineTitle(input.title);
          const result = yield* threads
            .dispatch({
              type: "thread.fork",
              commandId,
              sourceThreadId: projection.thread.id,
              targetThreadId,
              sourcePoint,
              ...(title === undefined ? {} : { title }),
              createdBy: "agent",
              creationSource: "mcp",
            })
            .pipe(Effect.mapError(dispatchFailure));
          return { sequence: result.sequence, targetThreadId };
        }),
    ),
  ),
  mn_thread_configure: McpToolAccess.either(
    (input) =>
      input.modelSelection === undefined &&
      input.interactionMode === undefined &&
      input.runtimeMode === undefined,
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
        const caller = yield* readCaller();
        const {
          threads,
          projection: { thread },
        } = yield* readThread(input.threadId);
        if (input.runtimeMode !== undefined) {
          yield* resolveRuntimeMode(caller.limits.runtimeMode, input.runtimeMode);
          if (
            caller.scope.runtimeModeCeiling !== undefined &&
            isRuntimeModeAbove(input.runtimeMode, caller.scope.runtimeModeCeiling)
          ) {
            return yield* new OrchestratorMcpFailure({
              code: "runtime_mode_escalation_denied",
              message: `Requested runtimeMode ${input.runtimeMode} exceeds the ${caller.scope.runtimeModeCeiling} ceiling.`,
            });
          }
        }
        if (input.interactionMode !== undefined) {
          yield* resolveInteractionMode(caller.limits.interactionMode, input.interactionMode);
        }
        let lastSequence = 0;
        if (input.modelSelection !== undefined) {
          const providers = yield* (yield* ProviderRegistry.ProviderRegistry).getProviders;
          yield* refuseAgentModePick({
            callerRuntimeMode: caller.limits.runtimeMode,
            picked: input.modelSelection.options,
            descriptors: providerOptionDescriptors(
              providers.find(
                (provider) => provider.instanceId === input.modelSelection!.instanceId,
              ),
            ),
            held:
              thread.modelSelection.instanceId === input.modelSelection.instanceId
                ? thread.modelSelection.options
                : undefined,
          });
          const type = modelSelectionCommandType(thread.providerInstanceId, input.modelSelection);
          const result = yield* threads
            .dispatch({
              type,
              threadId: thread.id,
              commandId: yield* newCommandId(),
              modelSelection: input.modelSelection,
            })
            .pipe(Effect.mapError(dispatchFailure));
          lastSequence = result.sequence;
        }
        if (input.interactionMode !== undefined) {
          const result = yield* threads
            .dispatch({
              type: "thread.interaction-mode.set",
              commandId: yield* newCommandId(),
              threadId: thread.id,
              interactionMode: input.interactionMode,
            })
            .pipe(Effect.mapError(dispatchFailure));
          lastSequence = result.sequence;
        }
        if (input.runtimeMode !== undefined) {
          const result = yield* threads
            .dispatch({
              type: "thread.runtime-mode.set",
              commandId: yield* newCommandId(),
              threadId: thread.id,
              runtimeMode: input.runtimeMode,
            })
            .pipe(Effect.mapError(dispatchFailure));
          lastSequence = result.sequence;
        }
        return { sequence: lastSequence };
      }),
    ),
  ),
  mn_pending_request: McpToolAccess.either(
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
        const { threads, projection, item } = yield* readQuestion({
          threadId: input.threadId,
          requestId,
        });
        const questionIds = new Set(item.questions.map((question) => question.id));
        const result = yield* threads
          .dispatch({
            type: "runtime-request.respond",
            threadId: projection.thread.id,
            commandId: yield* newCommandId(),
            requestId,
            answers: normalizeAnswerKeys(answers, questionIds),
            createdBy: "agent",
            creationSource: "mcp",
          })
          .pipe(Effect.mapError(dispatchFailure));
        return { sequence: result.sequence };
      }),
    ),
  ),
  mn_submit_output: McpToolAccess.actsAsCaller((input) =>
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
                  message: rejectionText(error),
                })
              : unavailable(),
          ),
        );
    }),
  ),
  mn_queue: McpToolAccess.either(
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
  mn_thread_organize: writesThread((input) =>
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
          command = {
            ...common,
            type: "thread.snooze",
            snoozedUntil: input.snoozedUntil ?? INDEFINITE_SNOOZE_UNTIL,
          };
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
        case "auto_settle_on":
        case "auto_settle_off":
          command = {
            ...common,
            type: "thread.auto-settle.set",
            enabled: input.action === "auto_settle_on",
          };
          break;
        case "tag":
        case "untag": {
          const tag = yield* required(input.tag, "tag");
          command = {
            ...common,
            type: "thread.tag.set",
            tag,
            tagged: input.action === "tag",
          };
          break;
        }
        default:
          command = { ...common, type: `thread.${input.action}` };
      }
      const result = yield* threads.dispatch(command).pipe(Effect.mapError(dispatchFailure));
      return { sequence: result.sequence };
    }),
  ),
  mn_thread_move_workspace: writesThread((input) =>
    Effect.gen(function* () {
      const callerContext = yield* readCaller();
      yield* assertNotLinked(callerContext, "move a thread between workspaces");
      if (input.target.type === "directory" || input.target.type === "project-directory") {
        yield* assertFullAccess(
          callerContext,
          "Moving a thread to an arbitrary directory or repairing a project root requires a full-access/default caller.",
        );
      }
      const { projection, caller } = yield* readThread(input.threadId);
      const workspaceService = yield* requireOptionalService(
        ThreadWorkspaceService.ThreadWorkspaceService,
        "ThreadWorkspaceService",
      );
      return yield* workspaceService
        .moveWorkspaceForAgent({
          threadId: projection.thread.id,
          target: input.target,
          byOwnAgent: caller?.id === projection.thread.id,
        })
        .pipe(Effect.mapError((error) => invalid(error.message)));
    }),
  ),
  mn_thread_diff: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      switch (input.action) {
        case "turn_diff": {
          const { projection } = yield* readThread(input.threadId);
          const queries = yield* requireOptionalService(
            CheckpointDiffQuery.CheckpointDiffQuery,
            "CheckpointDiffQuery",
          );
          const fromTurnCount = yield* required(input.fromTurnCount, "fromTurnCount");
          const toTurnCount = yield* required(input.toTurnCount, "toTurnCount");
          const diff = yield* queries
            .getTurnDiff({
              threadId: projection.thread.id,
              fromTurnCount,
              toTurnCount,
              ...(input.ignoreWhitespace === undefined
                ? {}
                : { ignoreWhitespace: input.ignoreWhitespace }),
            })
            .pipe(Effect.mapError((error) => invalid(error.message)));
          return {
            result: {
              ...diff,
              diff: boundText(diff.diff),
            },
          };
        }
        case "full_diff": {
          const { projection } = yield* readThread(input.threadId);
          const queries = yield* requireOptionalService(
            CheckpointDiffQuery.CheckpointDiffQuery,
            "CheckpointDiffQuery",
          );
          const toTurnCount = yield* required(input.toTurnCount, "toTurnCount");
          const diff = yield* queries
            .getFullThreadDiff({
              threadId: projection.thread.id,
              toTurnCount,
              ...(input.ignoreWhitespace === undefined
                ? {}
                : { ignoreWhitespace: input.ignoreWhitespace }),
            })
            .pipe(Effect.mapError((error) => invalid(error.message)));
          return {
            result: {
              ...diff,
              diff: boundText(diff.diff),
            },
          };
        }
        case "branch_commits": {
          const cwd = yield* resolveWorkspaceCwd(input);
          const review = yield* requireOptionalService(
            ReviewService.ReviewService,
            "ReviewService",
          );
          const commits = yield* review
            .getBranchCommits({
              cwd,
              ...(input.baseRef === undefined ? {} : { baseRef: input.baseRef }),
            })
            .pipe(Effect.mapError((error) => invalid(error.message)));
          return { result: commits };
        }
        case "diff_preview": {
          const cwd = yield* resolveWorkspaceCwd(input);
          if (input.sourceKind === "commit") {
            return yield* invalid(
              "diff_preview only supports sourceKind 'working-tree' or 'branch-range'.",
            );
          }
          const review = yield* requireOptionalService(
            ReviewService.ReviewService,
            "ReviewService",
          );
          const preview = yield* review
            .getDiffPreview({
              cwd,
              ...(input.baseRef === undefined ? {} : { baseRef: input.baseRef }),
              ...(input.commitSha === undefined ? {} : { commitSha: input.commitSha }),
              ...(input.sourceKind === undefined ? {} : { sourceKind: input.sourceKind }),
              ...(input.ignoreWhitespace === undefined
                ? {}
                : { ignoreWhitespace: input.ignoreWhitespace }),
            })
            .pipe(Effect.mapError((error) => invalid(error.message)));
          return { result: preview };
        }
        case "diff_file": {
          const cwd = yield* resolveWorkspaceCwd(input);
          const review = yield* requireOptionalService(
            ReviewService.ReviewService,
            "ReviewService",
          );
          const sourceKind = yield* required(input.sourceKind, "sourceKind");
          const changeType = yield* required(input.changeType, "changeType");
          const oldPath = yield* required(input.oldPath, "oldPath");
          const newPath = yield* required(input.newPath, "newPath");
          const contents = yield* review
            .getDiffFileContents({
              cwd,
              sourceKind,
              changeType,
              baseRef: input.baseRef ?? null,
              headRef: input.headRef ?? null,
              oldPath,
              newPath,
            })
            .pipe(Effect.mapError((error) => invalid(error.message)));
          return {
            result: {
              oldContents: boundText(contents.oldContents),
              newContents: boundText(contents.newContents),
            },
          };
        }
      }
    }),
  ),
  mn_thread_checkpoint_rollback: writesThread((input) =>
    Effect.gen(function* () {
      const { threads, projection } = yield* readThread(input.threadId, [
        "runs",
        "runtimeRequests",
      ]);
      if (threadHasUnfinishedWork(projection)) {
        return yield* invalid("Finish or stop the thread's active work before rolling back.");
      }
      const result = yield* threads
        .dispatch({
          type: "checkpoint.rollback",
          commandId: yield* newCommandId(),
          threadId: projection.thread.id,
          scopeId: input.scopeId,
          checkpointId: input.checkpointId,
          ...(input.restoreFiles === undefined ? {} : { restoreFiles: input.restoreFiles }),
        })
        .pipe(Effect.mapError(dispatchFailure));
      return { sequence: result.sequence };
    }),
  ),
  mn_thread_inspect: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      switch (input.action) {
        case "family": {
          const { threads, projection } = yield* readThread(input.threadId);
          const snapshot = yield* Effect.flatten(
            threads.readShellSnapshot({ location: "active", familyOf: projection.thread.id }),
          ).pipe(Effect.mapError(unavailable));
          return { result: snapshot };
        }
        case "worktree_threads": {
          const taskFolders = yield* requireOptionalService(TaskFolders.TaskFolders, "TaskFolders");
          let targetPath = input.worktreePath;
          if (targetPath === undefined) {
            const { projection } = yield* readThread(input.threadId);
            targetPath = projection.thread.worktreePath ?? undefined;
          } else {
            const known = yield* requireOptionalService(
              KnownWorkspaces.KnownWorkspaces,
              "KnownWorkspaces",
            );
            const allowed = yield* known.containsPath(targetPath);
            if (!allowed) {
              return yield* invalid("The worktreePath is outside every known project/worktree.");
            }
          }
          if (targetPath === undefined) {
            return { result: { threadIds: [] } };
          }
          const threadIds = yield* taskFolders
            .worktreeThreadIds(targetPath)
            .pipe(Effect.mapError((error) => invalid(error.message)));
          return { result: { worktreePath: targetPath, threadIds } };
        }
        case "native_child_work": {
          const { projection } = yield* readThread(input.threadId);
          const nativeQuery = yield* requireOptionalService(
            NativeChildWorkQuery.NativeChildWorkQuery,
            "NativeChildWorkQuery",
          );
          const work = yield* nativeQuery
            .getNativeChildWork({ threadId: projection.thread.id })
            .pipe(Effect.mapError((error) => invalid(error.message)));
          return { result: work };
        }
        case "search_thread": {
          const { threads, projection } = yield* readThread(input.threadId);
          const query = yield* required(input.query, "query");
          const result = yield* threads
            .searchThread({
              threadId: projection.thread.id,
              query,
            })
            .pipe(Effect.mapError(unavailable));
          return { result };
        }
        case "checkpoints": {
          const { projection } = yield* readThread(input.threadId, [
            "checkpointScopes",
            "checkpoints",
          ]);
          return {
            result: {
              checkpointScopes: projection.checkpointScopes,
              checkpoints: projection.checkpoints,
            },
          };
        }
        case "archived_shell": {
          const caller = yield* readCaller();
          const projectId =
            input.projectId ??
            (input.threadId !== undefined
              ? (yield* readThread(input.threadId)).projection.thread.projectId
              : caller.caller?.projectId);
          const snapshot = yield* Effect.flatten(
            caller.threads.readShellSnapshot({
              location: "archive",
              ...(projectId === undefined ? {} : { projectId }),
              ...(input.limit === undefined ? {} : { limit: input.limit }),
            }),
          ).pipe(Effect.mapError(unavailable));
          return { result: snapshot };
        }
      }
    }),
  ),
  mn_thread_sessions: McpToolAccess.either(
    (input) => input.action === "scan",
    McpToolAccess.reads(() =>
      Effect.gen(function* () {
        yield* readCaller();
        const scanner = yield* requireOptionalService(
          AgentSessionScanner.AgentSessionScanner,
          "AgentSessionScanner",
        );
        const result = yield* scanner.scan.pipe(Effect.mapError((error) => invalid(error.message)));
        return { result };
      }),
    ),
    McpToolAccess.writesEnvironment((input) =>
      Effect.gen(function* () {
        const caller = yield* readCaller();
        const projectId = yield* resolveProjectId(caller, input.projectId);
        const importer = yield* requireOptionalService(
          AgentSessionImporter.AgentSessionImporter,
          "AgentSessionImporter",
        );
        const result = yield* importer
          .importRecentAgentThreads({
            projectId,
            ...(input.expectedWorkspaceRoot === undefined
              ? {}
              : { expectedWorkspaceRoot: input.expectedWorkspaceRoot }),
          })
          .pipe(Effect.mapError((error) => invalid(error.message)));
        return { result };
      }),
    ),
  ),
  mn_thread_group: writesThread((input) =>
    Effect.gen(function* () {
      yield* threadGroupsOn;
      const { threads, projection } = yield* readThread(input.threadId);
      const common = { commandId: yield* newCommandId(), threadId: projection.thread.id };
      const current = projection.thread.group ?? null;
      if (input.action === "group" && !input.group) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "group requires `group` with an id and name.",
        });
      }
      // Repeating a call, or renaming the thread's own group, is safe. Moving is the user's call.
      if (input.action === "group" && current !== null && current.id !== input.group?.id) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `Thread is already in the group "${current.name}" (${current.id}). Use ungroup first to move it.`,
        });
      }
      const icon =
        input.group?.icon ?? (current?.id === input.group?.id ? current?.icon : undefined);
      const result = yield* threads
        .dispatch(
          input.action === "group" && input.group
            ? {
                ...common,
                type: "thread.group.set",
                group: { ...input.group, ...(icon ? { icon } : {}) },
                expectedGroup: current,
              }
            : { ...common, type: "thread.group.set", group: null },
        )
        .pipe(Effect.mapError(dispatchFailure));
      return { sequence: result.sequence };
    }),
  ),
});
