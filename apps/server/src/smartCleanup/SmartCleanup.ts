import {
  SmartCleanupDisabledError,
  SmartCleanupError,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ThreadShell,
  type SmartCleanupExcerpt,
  type SmartCleanupInspectInput,
  type SmartCleanupInspectResult,
  type SmartCleanupReport,
} from "@t3tools/contracts";
import { truncate } from "@t3tools/shared/String";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  normalizeThreadPullRequestKey,
  threadPullRequestKeyOf,
  visibleThreadPullRequests,
} from "../sourceControl/threadPullRequests.ts";
import { assessThread } from "./assessThread.ts";

const EXCERPT_CHARACTERS = 400;
/** A reply can end on empty messages, and a rewind leaves some behind, so several are read. */
const RECENT_REPLIES = 20;

const excerptOf = (
  message: OrchestrationV2ConversationMessage | undefined,
): SmartCleanupExcerpt | null =>
  message === undefined
    ? null
    : { text: truncate(message.text, EXCERPT_CHARACTERS), at: message.updatedAt };

const isUnsettled = (thread: OrchestrationV2ThreadShell | null) =>
  thread !== null &&
  thread.deletedAt === null &&
  thread.archivedAt === null &&
  thread.settledAt === null &&
  thread.settledOverride !== "settled";

/**
 * Reports which unsettled threads recorded facts say are done, need the user, or are waiting.
 * It only reads: it holds no orchestrator, so neither a report nor a row can change a thread.
 */
export class SmartCleanup extends Context.Service<
  SmartCleanup,
  {
    readonly report: Effect.Effect<
      SmartCleanupReport,
      SmartCleanupError | SmartCleanupDisabledError
    >;
    /** Assesses one thread again and returns the request and reply its row cites. */
    readonly inspect: (
      input: SmartCleanupInspectInput,
    ) => Effect.Effect<SmartCleanupInspectResult, SmartCleanupError | SmartCleanupDisabledError>;
  }
>()("t3/smartCleanup/SmartCleanup") {}

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const pullRequests = yield* PullRequestService.PullRequestService;

  // The Labs switch is the server's to honor: a client that skips it gets nothing.
  const requireEnabled = settings.getSettings.pipe(
    Effect.mapError((cause) => new SmartCleanupError({ cause })),
    Effect.filterOrFail(
      (current) => current.smartCleanupEnabled,
      () => new SmartCleanupDisabledError(),
    ),
  );

  const report: SmartCleanup["Service"]["report"] = Effect.gen(function* () {
    // The server's own filter for active, unsettled threads. The settlement sweep and the
    // clients' shell both leave some of them out.
    const snapshot = yield* projections.getShellSnapshot({
      location: "active",
      unsettledOnly: true,
    });
    // One read for every thread, after the shell: work that starts between the two reads leaves
    // a newer request or a failed run here, so it cannot produce a Ready.
    const openWork = yield* projections.getOpenWorkFacts(
      snapshot.threads.map((thread) => thread.id),
    );
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    return {
      generatedAt: now,
      rows: snapshot.threads.map((thread) =>
        assessThread({ thread, nowMs, openWork: openWork.get(thread.id) }),
      ),
    };
  }).pipe(
    Effect.mapError((cause) => new SmartCleanupError({ cause })),
    (read) => Effect.andThen(requireEnabled, read),
    Effect.withSpan("SmartCleanup.report"),
  );

  const inspect: SmartCleanup["Service"]["inspect"] = Effect.fn("SmartCleanup.inspect")(
    function* (input) {
      yield* Effect.annotateCurrentSpan({ threadId: input.threadId });
      const before = yield* projections.getThreadShell(input.threadId);
      if (before === null || !isUnsettled(before)) return { row: null, request: null, reply: null };
      // A merge is final, so only the other links are read from their host. A failed read stays
      // in the map as null, so the row cannot reuse the synced snapshot.
      const unmergedLinks = (thread: OrchestrationV2ThreadShell) =>
        visibleThreadPullRequests(thread.pullRequests ?? []).filter(
          (link) => link.snapshot?.state !== "merged",
        );
      const freshPullRequests = new Map(
        yield* Effect.forEach(
          unmergedLinks(before),
          (link) =>
            pullRequests
              .summary(
                {
                  projectId: before.projectId,
                  host: normalizeThreadPullRequestKey(link).host,
                  repository: link.repository,
                  number: link.number,
                  allowStale: false,
                },
                { bypassCache: true, recoverTransientFailure: false },
              )
              .pipe(
                Effect.orElseSucceed(() => null),
                Effect.map((summary) => [threadPullRequestKeyOf(link), summary] as const),
              ),
          { concurrency: 4 },
        ),
      );
      // Host reads are slow. The thread, its runs and its messages are read after them, so the
      // verdict and the text beside it describe the same moment.
      const thread = yield* projections.getThreadShell(input.threadId);
      if (thread === null || !isUnsettled(thread)) return { row: null, request: null, reply: null };
      // A link added while the host was read has no fresh answer: it is unread, not trusted.
      for (const link of unmergedLinks(thread)) {
        const key = threadPullRequestKeyOf(link);
        if (!freshPullRequests.has(key)) freshPullRequests.set(key, null);
      }
      const openWork = (yield* projections.getOpenWorkFacts([input.threadId])).get(input.threadId);
      const row = assessThread({
        thread,
        nowMs: DateTime.toEpochMillis(yield* DateTime.now),
        openWork,
        freshPullRequests,
      });
      // The message the verdict was anchored on, so the quote and the row agree.
      const requestId = openWork?.request?.messageId;
      const request =
        requestId === undefined
          ? undefined
          : (yield* projections.getMessagesById(input.threadId, [requestId])).get(requestId);
      const recent = yield* projections.getThreadRecords(input.threadId, ["messages", "runs"], {
        messageRoles: ["assistant"],
        recentMessageLimit: RECENT_REPLIES,
        runStatuses: ["rolled_back"],
      });
      // A rewind takes a run's messages out of the conversation, so they are not quoted.
      const rewound = new Set(recent.runs.map((run) => run.id));
      const reply = recent.messages.findLast(
        (message) =>
          message.text.trim() !== "" && (message.runId === null || !rewound.has(message.runId)),
      );
      return {
        row,
        request: excerptOf(request),
        reply: excerptOf(reply),
      };
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError((cause) => new SmartCleanupError({ threadId: input.threadId, cause })),
        (read) => Effect.andThen(requireEnabled, read),
      ),
  );

  return SmartCleanup.of({ report, inspect });
});

export const layer = Layer.effect(SmartCleanup, make);
