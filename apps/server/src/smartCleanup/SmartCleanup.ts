import {
  isListedThreadLineage,
  SmartCleanupDisabledError,
  SmartCleanupError,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ThreadShell,
  type ProjectId,
  type PullRequestSummary,
  type SmartCleanupExcerpt,
  type SmartCleanupInspectInput,
  type SmartCleanupInspectResult,
  type SmartCleanupReport,
} from "@t3tools/contracts";
import { resolveProjectScripts, settleProjectScript } from "@t3tools/shared/projectScripts";
import { truncate } from "@t3tools/shared/String";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { settlementPullRequestLinks } from "../orchestration-v2/ThreadSettlementService.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  normalizeThreadPullRequestKey,
  threadPullRequestKeyOf,
} from "../sourceControl/threadPullRequests.ts";
import { assessThread } from "./assessThread.ts";

const EXCERPT_CHARACTERS = 400;
/** Wakes and agent messages share the user role, so the user's last message can sit behind them. */
const RECENT_USER_MESSAGES = 30;

const excerptOf = (
  message: OrchestrationV2ConversationMessage | undefined,
): SmartCleanupExcerpt | null =>
  message === undefined || message.text.trim() === ""
    ? null
    : { text: truncate(message.text, EXCERPT_CHARACTERS), at: message.createdAt };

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
  const projects = yield* ProjectStore.ProjectStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const pullRequests = yield* PullRequestService.PullRequestService;

  const projectsWithSettleScript = Effect.fn("SmartCleanup.projectsWithSettleScript")(function* (
    projectIds?: ReadonlyArray<ProjectId>,
  ) {
    const current = yield* settings.getSettings;
    const shells = yield* projects.listShells(
      projectIds === undefined ? undefined : { projectIds },
    );
    return new Set(
      shells
        .filter((project) => settleProjectScript(resolveProjectScripts(current, project)) !== null)
        .map((project) => project.id),
    );
  });

  // Runs once per thread of a report, so the report's span covers it.
  const assess = Effect.fnUntraced(function* (
    thread: OrchestrationV2ThreadShell,
    scripted: ReadonlySet<ProjectId>,
    freshPullRequests?: ReadonlyMap<string, PullRequestSummary | null>,
  ) {
    const idle = thread.activityRunStatus == null && thread.pendingRuntimeRequest === null;
    return assessThread({
      thread,
      nowMs: DateTime.toEpochMillis(yield* DateTime.now),
      // Only a delegated thread has a result for a parent to take.
      deliveryPending:
        idle && !isListedThreadLineage(thread.lineage)
          ? yield* projections.hasPendingDelegatedCompletion(thread.id)
          : false,
      settleRunsScript: thread.worktreePath !== null && scripted.has(thread.projectId),
      ...(freshPullRequests === undefined ? {} : { freshPullRequests }),
    });
  });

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
    const scripted = yield* projectsWithSettleScript();
    const rows = yield* Effect.forEach(snapshot.threads, (thread) => assess(thread, scripted), {
      concurrency: 8,
    });
    return { generatedAt: yield* DateTime.now, rows };
  }).pipe(
    Effect.mapError((cause) => new SmartCleanupError({ cause })),
    (read) => Effect.andThen(requireEnabled, read),
    Effect.withSpan("SmartCleanup.report"),
  );

  const inspect: SmartCleanup["Service"]["inspect"] = Effect.fn("SmartCleanup.inspect")(
    function* (input) {
      const thread = yield* projections.getThreadShell(input.threadId);
      if (
        thread === null ||
        thread.deletedAt !== null ||
        thread.archivedAt !== null ||
        thread.settledAt !== null ||
        thread.settledOverride === "settled"
      ) {
        return { row: null, request: null, reply: null };
      }
      // A failed read stays in the map as null, so the row cannot reuse the synced snapshot.
      const freshPullRequests = input.refreshPullRequests
        ? new Map(
            yield* Effect.forEach(
              settlementPullRequestLinks(thread.pullRequests ?? []),
              (link) =>
                pullRequests
                  .summary(
                    {
                      projectId: thread.projectId,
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
          )
        : undefined;
      const row = yield* assess(
        thread,
        yield* projectsWithSettleScript([thread.projectId]),
        freshPullRequests,
      );
      // Read by role: a long reply is many assistant messages, which would crowd the request out.
      const recent = (role: OrchestrationV2ConversationMessage["role"], limit: number) =>
        projections
          .getThreadRecords(input.threadId, ["messages"], {
            messageRoles: [role],
            recentMessageLimit: limit,
          })
          .pipe(Effect.map((records) => records.messages.toReversed()));
      const userMessages = yield* recent("user", RECENT_USER_MESSAGES);
      return {
        row,
        // A wake or an agent's message is never quoted as the user's words: with no message of
        // theirs in reach, the row cites none.
        request: excerptOf(userMessages.find((message) => message.createdBy === "user")),
        reply: excerptOf((yield* recent("assistant", 1))[0]),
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
