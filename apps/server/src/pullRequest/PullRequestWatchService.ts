import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  PullRequestChecksState,
  PullRequestRef,
  PullRequestUnavailableError,
} from "@t3tools/contracts/pullRequest";
import type { PullRequestWatchUntil } from "@t3tools/contracts/threadPullRequest";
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
  namesPullRequest,
  resolveBranchTarget,
  resolveTarget,
  type PullRequestBranchHasNoneError,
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

export const readWatchStart = Effect.fn("PullRequestWatchService.readWatchStart")(function* (
  pullRequests: PullRequestService.PullRequestService["Service"],
  reference: PullRequestRef,
  previouslyPassed: boolean,
) {
  const read = yield* pullRequests
    .summary(reference, { recoverTransientFailure: false, bypassCache: true })
    .pipe(Effect.catchTags({ PullRequestOperationError: () => Effect.undefined }));
  let checksState = read?.checksState ?? undefined;
  let pendingGateChecksAtStart: ReadonlyArray<string> = [];
  if (
    read?.state === "open" &&
    (checksState === "passing" || checksState === "pending" || previouslyPassed)
  ) {
    const checks = yield* pullRequests.checks(reference, { bypassCache: true }).pipe(
      Effect.catchTags({
        PullRequestOperationError: () => Effect.succeed(null),
        PullRequestUnavailableError: () => Effect.succeed(null),
      }),
    );
    const current = (checks?.checks ?? []).filter((check) => check.placeholder !== true);
    const hasRequired = current.some((check) => check.required === true);
    const pending = current.filter(
      (check) =>
        check.status === "pending" ||
        check.status === "action-required" ||
        (check.required === true && (check.status === "skipped" || check.status === "neutral")),
    );
    // GitLab can finish between reads. Without required flags the whole pipeline is the gate.
    // A pending rollup with a green required gate, however, may just be an advisory job.
    const finishedBetweenReads =
      checksState === "pending" &&
      !hasRequired &&
      checks?.checks.every((check) => !check.placeholder && check.status === "success");
    pendingGateChecksAtStart = (finishedBetweenReads ? current : pending)
      .filter((check) => !hasRequired || check.required === true)
      .map((check) => check.name);
    if (checksState === "passing") {
      if (current.some((check) => check.status === "failure" || check.status === "cancelled")) {
        checksState = "failing";
      } else if (pending.length > 0) {
        checksState = "pending";
      }
    }
  }
  return {
    state: read?.state,
    checksState,
    seed: {
      ...(read !== undefined && { checksPending: checksState === "pending" }),
      ...(pendingGateChecksAtStart.length > 0 && { pendingGateChecksAtStart }),
    },
  };
});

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
    const target = namesPullRequest(input.target)
      ? yield* resolveTarget(input.target, project)
      : yield* resolveBranchTarget(thread, project, (ref) =>
          pullRequests.summary(ref).pipe(
            Effect.catchTags({
              PullRequestOperationError: (cause) =>
                Effect.fail(new PullRequestWatchFailedError({ cause })),
            }),
          ),
        );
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
    const start =
      watching && !wasWatching
        ? yield* readWatchStart(
            pullRequests,
            {
              projectId: thread.projectId,
              host: target.host,
              repository: target.repository,
              number: target.number,
              allowStale: false,
            },
            before?.endedWatch?.passed === true,
          )
        : undefined;
    if (start?.state === "merged" || start?.state === "closed") return alreadyEnded(start.state);
    let checksStateAtStart = start?.checksState;
    const uuid = yield* random.uuidV4().pipe(Effect.orDie);
    const update = Effect.gen(function* () {
      if (watching && (stoppedBy.get(callKey) ?? 0) > call) {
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
      const result = yield* engine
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
          ...start?.seed,
        })
        .pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause as Cause.Cause<never>)
              : Effect.fail(new PullRequestWatchFailedError({ cause })),
          ),
        );
      if (watching || result.replayed) return;
      for (const { event } of result.storedEvents) {
        if (event.type !== "thread.pull-request-synced") continue;
        const link = watchedLink(event.payload);
        if (link?.watch === undefined && link?.endedWatch) {
          lastStop.set(callKey, {
            call,
            through: lastCall,
            endedStartedAt: link.endedWatch.startedAt,
          });
        }
      }
    });
    // A cancellation after commit must not lose the stop before a waiting start sees it.
    const after = yield* dispatchLocks.withLock(
      callKey,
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
