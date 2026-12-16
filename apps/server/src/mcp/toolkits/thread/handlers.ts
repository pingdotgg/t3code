import {
  type CommandId,
  type ProviderUserInputAnswers,
  type RuntimeRequestId,
  MessageId,
  ThreadId,
  IssueTrackerKind,
  type ProjectId,
  type WorkItemId,
  type OrchestrationV2ThreadProjection,
  type RunId,
  OrchestratorMcpFailure,
  type OrchestrationV2Command,
  isBotLaneThreadId,
} from "@t3tools/contracts";
import { INDEFINITE_SNOOZE_UNTIL } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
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
import { firstLineTitle } from "../../firstLineTitle.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import type * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadLaunchService from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadMessageIntake from "../../../orchestration-v2/ThreadMessageIntake.ts";
import * as WorkItems from "../../../work-items/WorkItemService.ts";
import * as BotSupervisionLaneService from "../../../assistant/BotSupervisionLaneService.ts";
import * as TrackerIssues from "../../../issue/IssueService.ts";
import * as RequirementIssues from "../../../sourceControl/IssueService.ts";
import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import * as ScheduledTasks from "../../../scheduledTasks/ScheduledTaskService.ts";
import { readBotStatus } from "../../../assistant/botStatus.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import { queuedRunsInDeliveryOrder } from "../../../orchestration-v2/QueuedRunOrder.ts";
import { rejectionText } from "../../../orchestration-v2/runOutput.ts";
import { ThreadToolkit } from "./tools.ts";

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const MARK = /^\p{M}/u;

// Keep whole grapheme clusters within the code point limit so a flag or joined emoji is never cut.
function cutQueuedText(text: string, limit: number) {
  const starts: number[] = [];
  let count = 0;
  for (const { index, segment } of graphemes.segment(text)) {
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
const required = <A>(value: A | undefined, name: string) =>
  value === undefined
    ? Effect.fail(
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `This action needs \`${name}\`.`,
        }),
      )
    : Effect.succeed(value);
const workItemFailure = (error: { readonly message: string }) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });

const botEnabled = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.botThreadId === null)
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Bot is turned off on this machine.",
    });
  if (scope.thread !== undefined && !McpInvocationContext.isBotCaller(scope))
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Only the Bot or its supervision lanes can manage Bot work.",
    });
});

const requireWorkItems = Effect.gen(function* () {
  const service = yield* Effect.serviceOption(WorkItems.WorkItemService);
  if (Option.isNone(service))
    return yield* new OrchestratorMcpFailure({
      code: "orchestration_error",
      message: "Task storage is unavailable.",
    });
  return service.value;
});

const proposalFromInput = Effect.fn("mcp.botProposalFromInput")(function* (input: {
  projectId: ProjectId;
  title: string;
  body?: string | undefined;
  tracker?: IssueTrackerKind | undefined;
  scope?: string | undefined;
  host?: string | undefined;
  labels?: ReadonlyArray<string> | undefined;
  assignees?: ReadonlyArray<string> | undefined;
  sourceThreadId?: ThreadId | undefined;
  workItemId?: WorkItemId | undefined;
}) {
  const trackerIssues = yield* Effect.serviceOption(TrackerIssues.IssueService);
  const requirementIssues = yield* Effect.serviceOption(RequirementIssues.IssueService);
  const projectId = input.projectId;
  let tracker = input.tracker;
  if (tracker === undefined) {
    // A git-host tracker resolves through its binding; a Meituan-only project falls back to its
    // requirement source.
    if (Option.isSome(trackerIssues)) {
      const resolved = yield* Effect.result(trackerIssues.value.projectScope(projectId));
      if (resolved._tag === "Success") tracker = resolved.success.tracker;
    }
    if (tracker === undefined && Option.isSome(requirementIssues)) {
      const resolved = yield* requirementIssues.value
        .sources({ projectIds: [projectId] })
        .pipe(Effect.mapError(unavailable));
      const first = resolved[0]?.sources[0];
      if (first !== undefined) tracker = IssueTrackerKind.make(first.provider);
    }
  }
  if (tracker === undefined)
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "This project has no issue tracker configured. Pass `tracker` and its scope.",
    });

  const common = {
    projectId,
    title: input.title,
    ...(input.body === undefined ? {} : { body: input.body }),
    ...(input.labels === undefined ? {} : { labels: [...input.labels] }),
    ...(input.assignees === undefined ? {} : { assignees: [...input.assignees] }),
    ...(input.sourceThreadId === undefined ? {} : { sourceThreadId: input.sourceThreadId }),
    ...(input.workItemId === undefined ? {} : { workItemId: input.workItemId }),
  } as const;

  if (tracker === "meituan") {
    if (Option.isNone(requirementIssues))
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "Meituan issue sources are unavailable in this environment.",
      });
    const resolved = yield* requirementIssues.value
      .sources({ projectIds: [projectId] })
      .pipe(Effect.mapError(unavailable));
    const source = (resolved[0]?.sources ?? []).find(
      (candidate) =>
        candidate.provider === "meituan" &&
        (input.scope === undefined || candidate.scope === input.scope) &&
        (input.host === undefined || candidate.host === input.host),
    );
    if (source === undefined)
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "Choose a Meituan issue source configured for this project.",
      });
    return {
      ...common,
      tracker: IssueTrackerKind.make("meituan"),
      scope: source.scope,
      host: source.host,
    };
  }

  if (Option.isNone(trackerIssues))
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "Issue trackers are unavailable in this environment.",
    });
  const resolved = yield* trackerIssues.value
    .projectScope(projectId, input.scope === undefined ? undefined : { scope: input.scope })
    .pipe(Effect.mapError(unavailable));
  if (resolved.tracker !== tracker)
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: `This project is not bound to the ${tracker} tracker.`,
    });
  return {
    ...common,
    tracker: IssueTrackerKind.make(tracker),
    scope: resolved.scope,
    host: resolved.host,
  };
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
  t3_bot_lane_escalate: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      yield* botEnabled;
      const scope = yield* McpInvocationContext.McpInvocationContext;
      if (scope.thread === undefined || !isBotLaneThreadId(scope.thread.threadId)) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "Only a supervision lane can escalate to the Bot router.",
        });
      }
      const lane = yield* Effect.serviceOption(BotSupervisionLaneService.BotSupervisionLaneService);
      if (Option.isNone(lane)) return yield* unavailable();
      const result = yield* lane.value.escalateFromLane({
        laneThreadId: scope.thread.threadId,
        kind: input.kind,
        summary: input.summary,
        ...(input.detail === undefined ? {} : { detail: input.detail }),
        ...(input.sourceRunId === undefined ? {} : { sourceRunId: input.sourceRunId }),
      });
      switch (result.reason) {
        case "escalated":
        case "duplicate":
        case "superseded":
          return result;
        case "invalid_lane":
        case "disabled":
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: result.message,
          });
        case "not_supervised":
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: result.message,
          });
        case "unavailable":
        case "dispatch_failed":
          return yield* new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: result.message,
          });
      }
    }),
  ),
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
  t3_thread_search: McpToolAccess.readsHistory((input) =>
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
                  message: rejectionText(error),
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
        default:
          command = { ...common, type: `thread.${input.action}` };
      }
      const result = yield* threads.dispatch(command).pipe(Effect.mapError(dispatchFailure));
      return { sequence: result.sequence };
    }),
  ),
  t3_bot_status: McpToolAccess.readsHistory(() =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      return yield* readBotStatus(scope).pipe(Effect.mapError(unavailable));
    }),
  ),
  t3_bot_todo: McpToolAccess.either(
    (input) => input.action === "list",
    McpToolAccess.readsHistory((input) =>
      Effect.gen(function* () {
        yield* botEnabled;
        const service = yield* requireWorkItems;
        const items = yield* service
          .listTodos({
            projectId: input.projectId,
            includeDone: input.includeDone,
            limit: input.limit ?? 50,
          })
          .pipe(Effect.mapError(unavailable));
        return { items };
      }),
    ),
    McpToolAccess.either(
      (input) => input.action === "start",
      McpToolAccess.startsThreads(
        () => ({ runtimeMode: undefined, interactionMode: undefined }),
        (input, modes) =>
          Effect.gen(function* () {
            yield* botEnabled;
            const service = yield* requireWorkItems;
            const launches = yield* Effect.serviceOption(ThreadLaunchService.ThreadLaunchService);
            if (Option.isNone(launches)) return yield* unavailable();
            const context = yield* readCaller();
            const id = yield* required(input.id, "id");
            const item = yield* service.get(id).pipe(Effect.mapError(unavailable));
            if (item.delivery !== undefined)
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: "This task tracks an external delivery and is not a simple Todo.",
              });
            if (item.archived || item.status === "done")
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: "Start a conversation from an open Todo.",
              });
            const projectId = input.projectId ?? item.projectId;
            const botThreadId = context.scope.botThreadId ?? null;
            const botShell =
              botThreadId === null
                ? null
                : yield* context.threads
                    .getThreadShell(botThreadId)
                    .pipe(Effect.orElseSucceed(() => null));
            if (botShell !== null && botShell.projectId === projectId)
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message:
                  "The Bot coordination project is not a development target. Pass the code project's projectId.",
              });
            if (context.caller === undefined) return yield* unavailable();
            const commandId = yield* newCommandId();
            const text =
              input.prompt ??
              [`Work on this Todo: ${item.title}`, item.description].filter(Boolean).join("\n\n");
            const launched = yield* launches.value
              .launch({
                commandId,
                projectId,
                title: item.title,
                modelSelection: context.caller.modelSelection,
                runtimeMode: modes.runtimeMode,
                interactionMode: modes.interactionMode,
                workspaceStrategy: input.workspaceStrategy ?? { type: "root" },
                initialMessage: {
                  messageId: MessageId.make(`mcp:todo:${commandId}`),
                  text,
                  attachments: [],
                },
                createdBy: "agent",
                creationSource: "mcp",
              })
              .pipe(Effect.mapError(unavailable));
            const updated = yield* service
              .attachTodoThread({
                id: item.id,
                projectId,
                threadId: launched.threadId,
                title: item.title,
              })
              .pipe(Effect.mapError(workItemFailure));
            return {
              item: updated,
              threadId: launched.threadId,
              link: McpInvocationContext.threadLinkFor(
                context.scope,
                launched.threadId,
                item.title,
              ),
            };
          }),
        { refused: "start a development thread" },
      ),
      McpToolAccess.writes((input) =>
        Effect.gen(function* () {
          yield* botEnabled;
          const service = yield* requireWorkItems;
          if (input.action === "create") {
            const title = yield* required(input.title, "title");
            const context = yield* readCaller();
            const projectId = input.projectId ?? context.caller?.projectId;
            if (projectId === undefined)
              return yield* new OrchestratorMcpFailure({
                code: "target_required",
                message: "Pass projectId: this MCP client is not running inside a Bot thread.",
              });
            const result = yield* service
              .mutate({
                type: "create",
                commandId: yield* newCommandId(),
                projectId,
                title,
                description: input.description ?? "",
                constraints: [],
                acceptanceCriteria: [],
                priority: input.priority ?? "P3",
                sources: [],
              })
              .pipe(Effect.mapError(workItemFailure));
            return { item: result.item };
          }
          const id = yield* required(input.id, "id");
          if (input.action === "archive" || input.action === "unarchive") {
            const item = yield* service
              .archiveTodo({ id, archived: input.action === "archive" })
              .pipe(Effect.mapError(workItemFailure));
            return { item };
          }
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Use `start` to launch a Todo's conversation.",
          });
        }),
      ),
    ),
  ),
  t3_bot_propose_issue: McpToolAccess.either(
    (input) => input.confirmed !== true,
    McpToolAccess.writes((input) =>
      Effect.gen(function* () {
        yield* botEnabled;
        const lane = yield* Effect.serviceOption(
          BotSupervisionLaneService.BotSupervisionLaneService,
        );
        if (Option.isNone(lane)) return yield* unavailable();
        const proposal = yield* proposalFromInput(input);
        const item = yield* lane.value.proposeIssueCreate(proposal);
        return { status: "pending_confirmation" as const, inboxItemId: item.id, proposal };
      }),
    ),
    McpToolAccess.writes((input) =>
      Effect.gen(function* () {
        yield* botEnabled;
        const lane = yield* Effect.serviceOption(
          BotSupervisionLaneService.BotSupervisionLaneService,
        );
        if (Option.isNone(lane)) return yield* unavailable();
        const proposal = yield* proposalFromInput(input);
        const result = yield* lane.value.executeIssueCreateProposal(proposal);
        if (!result.ok)
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: result.message ?? "Could not create the issue.",
          });
        return {
          status: "created" as const,
          workItemId: result.workItemId,
          issueUrl: result.issueUrl,
          threadId: result.threadId,
          sideChatThreadId: result.sideChatThreadId,
          message: result.message,
        };
      }),
    ),
  ),
  t3_thread_watch: McpToolAccess.either(
    (input) => input.action === "list",
    McpToolAccess.reads(() =>
      Effect.gen(function* () {
        const settingsService = yield* ServerSettings.ServerSettingsService;
        const settings = yield* settingsService.getSettings.pipe(Effect.mapError(unavailable));
        return {
          globalSupervision: settings.botGlobalSupervision,
          watchedThreadIds: settings.botWatchedThreadIds,
          excludedThreadIds: settings.botExcludedThreadIds,
        };
      }),
    ),
    writesThread((input) =>
      Effect.gen(function* () {
        const settingsService = yield* ServerSettings.ServerSettingsService;
        const readResult = yield* readThread(input.threadId).pipe(Effect.result);
        if (readResult._tag === "Failure") {
          const error = readResult.failure;
          if (
            input.action !== "unwatch" ||
            input.threadId === undefined ||
            error.code !== "thread_not_found"
          ) {
            return yield* error;
          }
          const current = yield* settingsService.getSettings.pipe(Effect.mapError(unavailable));
          if (!current.botWatchedThreadIds.includes(input.threadId)) {
            return yield* error;
          }
          const updated = yield* settingsService
            .updateSettings({
              botWatchedThreadIds: current.botWatchedThreadIds.filter(
                (id) => id !== input.threadId,
              ),
            })
            .pipe(Effect.mapError(unavailable));
          return {
            globalSupervision: updated.botGlobalSupervision,
            watchedThreadIds: updated.botWatchedThreadIds,
            excludedThreadIds: updated.botExcludedThreadIds,
          };
        }
        const { projection } = readResult.success;
        const targetThreadId = projection.thread.id;
        const current = yield* settingsService.getSettings.pipe(Effect.mapError(unavailable));
        if (targetThreadId === current.botThreadId) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Bot cannot supervise its own coordinator thread.",
          });
        }
        if (isBotLaneThreadId(targetThreadId)) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Bot cannot supervise a supervision lane thread.",
          });
        }
        if (
          projection.thread.lineage.relationshipToParent === "subagent" ||
          projection.thread.lineage.sideChat === true
        ) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Bot only supervises top-level threads, not subagent or side-chat threads.",
          });
        }
        const nextWatched =
          input.action === "watch"
            ? current.botWatchedThreadIds.includes(targetThreadId)
              ? current.botWatchedThreadIds
              : [...current.botWatchedThreadIds, targetThreadId]
            : current.botWatchedThreadIds.filter((id) => id !== targetThreadId);
        const nextExcluded =
          input.action === "watch"
            ? current.botExcludedThreadIds.filter((id) => id !== targetThreadId)
            : current.botExcludedThreadIds.includes(targetThreadId)
              ? current.botExcludedThreadIds
              : [...current.botExcludedThreadIds, targetThreadId];
        const updated = yield* settingsService
          .updateSettings({
            botWatchedThreadIds: nextWatched,
            botExcludedThreadIds: nextExcluded,
          })
          .pipe(Effect.mapError(unavailable));
        return {
          globalSupervision: updated.botGlobalSupervision,
          watchedThreadIds: updated.botWatchedThreadIds,
          excludedThreadIds: updated.botExcludedThreadIds,
        };
      }),
    ),
  ),

  t3_thread_group: writesThread((input) =>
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
