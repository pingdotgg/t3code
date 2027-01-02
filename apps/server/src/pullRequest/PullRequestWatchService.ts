import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  PullRequestChecksState,
  PullRequestUnavailableError,
} from "@t3tools/contracts/pullRequest";
import type {
  PullRequestWatchUntil,
  ThreadPullRequestKey,
} from "@t3tools/contracts/threadPullRequest";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as PullRequestService from "./PullRequestService.ts";
import {
  linksTo,
  namesPullRequest,
  publicTarget,
  resolveBranchTarget,
  resolveTarget,
  type PullRequestBranchHasNoneError,
  type PullRequestTarget,
  type PullRequestTargetError,
  type ResolvedTarget,
} from "./pullRequestTarget.ts";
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
      /** Default: the PR of the thread's branch. */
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
      | PullRequestBranchHasNoneError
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
  // Only a service stop that ended the exact watch a concurrent start saw can authorize its restart.
  const lastStop = new Map<
    string,
    { readonly call: number; readonly through: number; readonly endedStartedAt: string }
  >();
  const dispatchLocks = yield* KeyedLock.make<string>();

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

  const dispatch = (command: Parameters<typeof engine.dispatch>[0]) =>
    engine
      .dispatch(command)
      .pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause as Cause.Cause<never>)
            : Effect.fail(new PullRequestWatchFailedError({ cause })),
        ),
      );

  // Keep the registration span stable across the service extraction.
  const setWatching = Effect.fn("PullRequestsToolkit.setWatching")(function* (input: {
    readonly threadId: ThreadId;
    readonly target: PullRequestTarget;
    readonly watching: boolean;
    readonly until?: PullRequestWatchUntil | undefined;
  }) {
    const { watching } = input;
    const call = yield* Effect.acquireRelease(
      Effect.sync(() => {
        inFlight.add(++lastCall);
        return lastCall;
      }),
      (call) =>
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
    const named = namesPullRequest(input.target)
      ? yield* resolveTarget(input.target, project)
      : yield* resolveBranchTarget(thread, project, (ref) =>
          pullRequests.summary(ref).pipe(
            Effect.catchTags({
              PullRequestOperationError: (cause) =>
                Effect.fail(new PullRequestWatchFailedError({ cause })),
            }),
          ),
        );
    const target = publicTarget(named, yield* pullRequests.publicHost(thread.projectId, named));
    const linksIn = (shell: Parameters<typeof threadPullRequestsOf>[0]) =>
      linksTo(threadPullRequestsOf(shell), target, (link) =>
        pullRequests.publicHost(thread.projectId, link),
      );
    const linked = yield* linksIn(thread);
    // A pull request can be linked under two names. Watch one of them, but stop both.
    const before = linked.find((link) => link.watch !== undefined) ?? linked[0];
    const key = before ?? target;
    const callKeyOf = (name: ThreadPullRequestKey) =>
      `${thread.id}\u0000${threadPullRequestKeyOf(name)}`;
    const callKey = callKeyOf(key);
    // A call that gave up on a slow GitHub proxy knows the pull request only by the proxy's host.
    const callKeys = new Set([key, target, named].map(callKeyOf));
    if (!watching) {
      for (const name of callKeys) stoppedBy.set(name, Math.max(stoppedBy.get(name) ?? 0, call));
    }
    const watchedLink = (
      shell: Parameters<typeof threadPullRequestsOf>[0],
      name: ThreadPullRequestKey = key,
    ) =>
      threadPullRequestsOf(shell).find(
        (link) => link.source !== "stack-dismissed" && threadPullRequestKeysEqual(link, name),
      );
    const recordStop = (
      name: ThreadPullRequestKey,
      result: Effect.Success<ReturnType<typeof dispatch>>,
    ) => {
      if (result.replayed) return;
      for (const { event } of result.storedEvents) {
        if (event.type !== "thread.pull-request-synced") continue;
        const link = watchedLink(event.payload, name);
        if (link?.watch === undefined && link?.endedWatch) {
          lastStop.set(callKeyOf(name), {
            call,
            through: lastCall,
            endedStartedAt: link.endedWatch.startedAt,
          });
        }
      }
    };
    if (watching && thread.lineage.relationshipToParent === "subagent") {
      const { parentThreadId } = thread.lineage;
      const parent =
        parentThreadId === null
          ? null
          : yield* engine
              .getThreadShell(parentThreadId)
              .pipe(Effect.mapError((cause) => new PullRequestWatchFailedError({ cause })));
      // A captain's threads see their own pull requests through.
      if (parent?.captain == null) return yield* new PullRequestWatchFromSubagentError();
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
    const update = Effect.gen(function* () {
      if (watching && [...callKeys].some((name) => (stoppedBy.get(name) ?? 0) > call)) {
        checksStateAtStart = undefined;
        return;
      }
      const stop = lastStop.get(callKey);
      const expectedEndedWatch =
        before?.watch !== undefined &&
        stop !== undefined &&
        stop.call < call &&
        stop.through >= call &&
        stop.endedStartedAt === before.watch.startedAt
          ? before.watch.startedAt
          : (before?.endedWatch?.startedAt ?? null);
      const commandId = `server:mcp-pr-watch:${thread.id}:${uuid}`;
      const result = yield* dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make(commandId),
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
        ...(watching &&
          !wasWatching &&
          checksStateAtStart === undefined && { checksUnknown: true }),
      });
      if (watching) return;
      recordStop(key, result);
      // An earlier start can have linked it under another name since `linked` was read.
      const others = (yield* linksIn(yield* requireThread(thread.id))).filter(
        (link) => link.watch !== undefined && !threadPullRequestKeysEqual(link, key),
      );
      for (const [index, link] of others.entries()) {
        const stopped = yield* dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make(`${commandId}:${index}`),
          threadId: thread.id,
          host: link.host,
          repository: link.repository,
          number: link.number,
          watching,
        });
        recordStop(link, stopped);
      }
    });
    // A cancellation after commit must not lose the stop before a waiting start sees it.
    const after = yield* dispatchLocks.withLock(
      // Without the host, so that calls naming a proxied pull request differently take turns.
      `${thread.id}\u0000${key.repository.toLowerCase()}\u0000${key.number}`,
      (watching ? update : Effect.uninterruptible(update)).pipe(
        Effect.andThen(requireThread(thread.id)),
      ),
    );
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
  }, Effect.scoped);

  return PullRequestWatchService.of({ setWatching });
});

export const layer = Layer.effect(PullRequestWatchService, make);
