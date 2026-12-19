import {
  CommandId,
  ThreadId,
  type PullRequestChecksState,
  type PullRequestUnavailableError,
  type PullRequestWatchUntil,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as PullRequestService from "./PullRequestService.ts";
import {
  resolveTarget,
  type PullRequestTarget,
  type PullRequestTargetError,
  type ResolvedTarget,
} from "./pullRequestTarget.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import {
  threadPullRequestKeyOf,
  threadPullRequestKeysEqual,
  threadPullRequestsOf,
} from "../sourceControl/threadPullRequests.ts";

export class PullRequestWatchFailedError extends Schema.TaggedError<PullRequestWatchFailedError>()(
  "PullRequestWatchFailedError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not change whether the pull request is watched.";
  }
}

export class PullRequestWatchFromSubagentError extends Schema.TaggedError<PullRequestWatchFromSubagentError>()(
  "PullRequestWatchFromSubagentError",
  {},
) {
  override get message(): string {
    return "This thread is a subagent, so it cannot watch pull requests. Its parent thread owns the pull request: finish your task and report back instead.";
  }
}

export class PullRequestWatchThreadNotFoundError extends Schema.TaggedError<PullRequestWatchThreadNotFoundError>()(
  "PullRequestWatchThreadNotFoundError",
  { threadId: ThreadId },
) {
  override get message(): string {
    return `Thread ${this.threadId} was not found.`;
  }
}

export class PullRequestWatchService extends Context.Service<
  PullRequestWatchService,
  {
    readonly setWatching: (input: {
      readonly threadId: ThreadId;
      readonly target: PullRequestTarget;
      readonly watching: boolean;
      readonly until?: PullRequestWatchUntil | undefined;
    }) => Effect.Effect<
      ResolvedTarget & {
        readonly watching: boolean;
        readonly wasWatching: boolean;
        /** Set when the PR already ended, so no watch was registered. */
        readonly state?: "merged" | "closed";
        /** CI as the start read saw it. Checks that already passed never wake the watch. */
        readonly checksState?: PullRequestChecksState;
        /** Set when a stop leaves the thread snoozed, so it does not return to the inbox yet. */
        readonly snoozedUntil?: string;
      },
      | PullRequestWatchFailedError
      | PullRequestWatchFromSubagentError
      | PullRequestWatchThreadNotFoundError
      | PullRequestTargetError
      | PullRequestUnavailableError
    >;
  }
>()("t3/pullRequest/PullRequestWatchService") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const pullRequests = yield* PullRequestService.PullRequestService;
  const random = yield* SecureRandom.SecureRandom;
  // Calls are ordered as they arrive. A start must not register its watch after a later stop
  // for the same thread and pull request, or it would undo a stop that already returned.
  let lastCall = 0;
  const inFlight = new Set<number>();
  const stoppedBy = new Map<string, number>();
  // The last confirmed stop from this service per thread and pull request, the watch it ended,
  // and the last call that had arrived when it committed, so a start that arrived after it does
  // not take it for a later stop and a client stop is never credited to this service.
  const lastStop = new Map<
    string,
    { readonly call: number; readonly through: number; readonly endedStartedAt: string }
  >();
  // Serialize check+dispatch per thread and pull request so a later stop cannot finish between
  // a start's stoppedBy check and its dispatch.
  const dispatchLocks = new Map<string, { semaphore: Semaphore.Semaphore; users: number }>();
  const withDispatchLock = <A, E, R>(
    callKey: string,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    Effect.suspend(() => {
      const lock = dispatchLocks.get(callKey) ?? {
        semaphore: Semaphore.makeUnsafe(1),
        users: 0,
      };
      dispatchLocks.set(callKey, lock);
      lock.users += 1;
      return lock.semaphore
        .withPermits(1)(effect)
        .pipe(
          Effect.ensuring(
            Effect.sync(() => {
              lock.users -= 1;
              if (lock.users === 0) dispatchLocks.delete(callKey);
            }),
          ),
        );
    });

  const requireThread = Effect.fn("PullRequestWatchService.requireThread")(function* (
    threadId: ThreadId,
  ) {
    const thread = yield* engine
      .getThreadShell(threadId)
      .pipe(Effect.mapError((cause) => new PullRequestWatchFailedError({ cause })));
    if (thread === null || thread.deletedAt !== null) {
      return yield* new PullRequestWatchThreadNotFoundError({ threadId });
    }
    return thread;
  });

  // Keep the registration span stable across the service extraction.
  const setWatching = Effect.fn("PullRequestsToolkit.setWatching")(function* (input: {
    readonly threadId: ThreadId;
    readonly target: PullRequestTarget;
    readonly watching: boolean;
    readonly until?: PullRequestWatchUntil | undefined;
  }) {
    const { watching } = input;
    const call = ++lastCall;
    inFlight.add(call);
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        inFlight.delete(call);
        const oldest = Math.min(...inFlight);
        for (const [key, stop] of stoppedBy) if (stop < oldest) stoppedBy.delete(key);
        for (const [key, stop] of lastStop) if (stop.through < oldest) lastStop.delete(key);
      }),
    );
    const thread = yield* requireThread(input.threadId);
    const project = yield* pullRequests
      .addressedProject(thread.projectId)
      .pipe(Effect.mapError((cause) => new PullRequestWatchFailedError({ cause })));
    const target = yield* resolveTarget(input.target, project);
    const visibleLinks = threadPullRequestsOf(thread).filter(
      (link) => link.source !== "stack-dismissed",
    );
    // A link made before a repository rename keeps the old name, while its URL names the new one.
    const before =
      visibleLinks.find((link) => threadPullRequestKeysEqual(link, target)) ??
      visibleLinks.find((link) => {
        const named = sourceControlDefinitions.parseChangeRequestUrl(link.url)?.link;
        return named !== undefined && threadPullRequestKeysEqual(named, target);
      });
    const key = before ?? target;
    const callKey = `${thread.id}\u0000${threadPullRequestKeyOf(key)}`;
    if (!watching) stoppedBy.set(callKey, Math.max(stoppedBy.get(callKey) ?? 0, call));
    const watchedLink = (shell: Parameters<typeof threadPullRequestsOf>[0]) =>
      threadPullRequestsOf(shell).find(
        (link) => link.source !== "stack-dismissed" && threadPullRequestKeysEqual(link, key),
      );
    if (watching && thread.lineage.relationshipToParent === "subagent") {
      return yield* new PullRequestWatchFromSubagentError();
    }
    const wasWatching = before?.watch !== undefined;
    // A watch on an ended PR could only report that it ended, so report it now instead.
    const alreadyEnded = (state: "merged" | "closed") => ({
      ...target,
      watching: false,
      wasWatching,
      state,
    });
    // A closed snapshot still gets a read below, since the PR may have reopened.
    if (watching && before?.snapshot?.state === "merged") return alreadyEnded("merged");
    // A pending rollup has no failure yet, so any failure the first read finds is news.
    let checksPendingAtStart: boolean | undefined;
    let checksStateAtStart: PullRequestChecksState | undefined;
    if (watching && !wasWatching) {
      const read = yield* pullRequests
        .summary(
          {
            projectId: thread.projectId,
            host: target.host,
            repository: target.repository,
            number: target.number,
            allowStale: false,
          },
          { recoverTransientFailure: false, bypassCache: true },
        )
        .pipe(
          Effect.catchTags({
            // Host and transport errors can recover while the watch is active.
            // A failed read leaves the seed to the link's last sync.
            PullRequestOperationError: () => Effect.undefined,
          }),
        );
      if (read?.state === "merged" || read?.state === "closed") return alreadyEnded(read.state);
      checksPendingAtStart = read === undefined ? undefined : read.checksState === "pending";
      checksStateAtStart = read?.checksState ?? undefined;
    }
    const uuid = yield* random.uuidV4().pipe(Effect.orDie);
    return yield* withDispatchLock(
      callKey,
      Effect.gen(function* () {
        if (watching && (stoppedBy.get(callKey) ?? 0) > call) {
          const current = yield* requireThread(thread.id);
          return { ...target, watching: watchedLink(current)?.watch !== undefined, wasWatching };
        }
        // Clients stop watches without this service, so the engine refuses the start when the link
        // was stopped since this call looked, unless by an earlier confirmed stop from this service.
        const earlierStop = lastStop.get(callKey);
        const expectedEndedWatch =
          before?.watch !== undefined &&
          earlierStop !== undefined &&
          earlierStop.call < call &&
          earlierStop.through >= call &&
          earlierStop.endedStartedAt === before.watch.startedAt
            ? before.watch.startedAt
            : (before?.endedWatch?.startedAt ?? null);
        const dispatchResult = yield* engine
          .dispatch({
            type: "thread.pull-request.watch",
            commandId: CommandId.make(`server:mcp-pr-watch:${thread.id}:${uuid}`),
            threadId: thread.id,
            host: key.host,
            repository: key.repository,
            number: key.number,
            watching,
            ...(watching ? { link: { url: target.url, source: "agent" as const } } : {}),
            ...(watching && input.until !== undefined && { until: input.until }),
            ...(watching && { expectedEndedWatch }),
            ...(watching && checksPendingAtStart !== undefined
              ? { checksPending: checksPendingAtStart }
              : {}),
          })
          .pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.failCause(cause as Cause.Cause<never>)
                : Effect.fail(new PullRequestWatchFailedError({ cause })),
            ),
          );
        const endedWatchStartedAt =
          !watching && dispatchResult.replayed !== true
            ? dispatchResult.storedEvents
                .flatMap((stored) => {
                  if (stored.event.type !== "thread.pull-request-synced") return [];
                  const link = watchedLink(stored.event.payload);
                  return link !== undefined && link.watch === undefined && link.endedWatch
                    ? [link.endedWatch.startedAt]
                    : [];
                })
                .at(0)
            : undefined;
        if (endedWatchStartedAt !== undefined) {
          lastStop.set(callKey, { call, through: lastCall, endedStartedAt: endedWatchStartedAt });
        }
        const after = yield* requireThread(thread.id);
        const now = yield* DateTime.now;
        const snoozedUntil =
          !watching && after.snoozedUntil != null && DateTime.isGreaterThan(after.snoozedUntil, now)
            ? DateTime.formatIso(after.snoozedUntil)
            : undefined;
        return {
          ...target,
          watching: watchedLink(after)?.watch !== undefined,
          wasWatching,
          ...(checksStateAtStart !== undefined && { checksState: checksStateAtStart }),
          ...(snoozedUntil !== undefined && { snoozedUntil }),
        };
      }),
    );
  }, Effect.scoped);

  return PullRequestWatchService.of({ setWatching });
});

export const layer = Layer.effect(PullRequestWatchService, make);
