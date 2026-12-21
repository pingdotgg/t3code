import {
  CommandId,
  isOrchestrationV2WorkActive,
  MessageId,
  type OrchestrationV2Notification,
  type PullRequestComment,
  type PullRequestDetail,
  type PullRequestInboxNotice,
  type ThreadPullRequestSnapshot,
  type ProjectId,
  type PullRequestRef,
  type PullRequestThreadCommentsResult,
  type ThreadPullRequestLink,
  type ThreadId,
  type ThreadPullRequestWatch,
} from "@t3tools/contracts";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import { commandIndicatesFailure, compactDynamicToolOutput } from "@t3tools/shared/toolOutput";
import {
  changeRequestsClosedBy,
  isChangeRequestCloseCommand,
} from "../sourceControl/sourceControlDefinitions.ts";
import {
  normalizeThreadPullRequestKey,
  threadPullRequestKeyOf,
  visibleThreadPullRequests,
} from "../sourceControl/threadPullRequests.ts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import {
  type ProviderChangeRequestActivity,
  type ProviderChangeRequestWatchFingerprint,
  type ProviderRemarkCursor,
  PullRequestProviderError,
} from "@t3tools/source-control-core/server/PullRequestProvider";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import { resolveInboxSettings } from "../pullRequest/resolveInboxSettings.ts";
import type { PullRequestTrackingSettings } from "@t3tools/shared/projectSettings";
import { closedPullRequestNotice, evaluatePullRequestInbox } from "./pullRequestInbox.ts";
import { forkParked } from "../serverActivation.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { isTerminalRunStatus } from "./ThreadManagementService.ts";
import {
  combinePullRequestWatchWakes,
  evaluatePullRequestWatch,
  PULL_REQUEST_WATCH_NO_CHECKS_MS,
  pullRequestWatchEndMessage,
  pullRequestWatchMessage,
} from "./pullRequestWatch.ts";

/**
 * The pull requests a `pull_request_merge` call merges, or undefined for any other tool or an
 * `auto` merge, which the host makes later. Some providers nest the arguments under `args`.
 */
const changeRequestsMergedByTool = (
  toolName: string | null,
  input: unknown,
): ReadonlySet<number> | "any" | undefined => {
  if (resolveT3McpToolId(toolName) !== "pull_request_merge") return undefined;
  const fields = Predicate.isObject(input)
    ? Predicate.isObject(input.args)
      ? input.args
      : input
    : undefined;
  if (fields?.auto === true) return undefined;
  // A stack merge also merges the layers below the one it names.
  return typeof fields?.number === "number" && fields.stack !== true
    ? new Set([fields.number])
    : "any";
};

/** Full sweeps spend the account's shared host quota on reviews as well as CI. */
const SWEEP_MINUTES = 2;
const CHECKS_INTERVAL = "30 seconds";
/** A push can target another branch, so an unchanged head cannot hold the thread forever. */
const PUSH_GRACE_MS = 30_000;
const READ_FAILURE_LIMIT = 8;
const CURSOR_FAILURE_LIMIT = 3;
/** Group reads in flight at once, inside the host's own request limit. */
const GROUP_READS = 4;
/** Without fingerprints, reread quiet PRs on snapshot changes or this interval to catch edits. */
const QUIET_REREAD_MS = 10 * 60_000;
/** Reread despite unchanged fingerprints; they miss review-thread comment edits. */
const FINGERPRINT_REREAD_MS = 30 * 60_000;

const isProviderError = Schema.is(PullRequestProviderError);

const providerFailureReason = (cause: Cause.Cause<PullRequestService.PullRequestError>) =>
  Option.match(Cause.findErrorOption(cause), {
    onNone: () => null,
    onSome: (error) =>
      error._tag === "PullRequestOperationError" && isProviderError(error.cause)
        ? error.cause.reason
        : null,
  });

const logFailure =
  (message: string, fields: Record<string, unknown>) =>
  <E>(cause: Cause.Cause<E>): Effect.Effect<void> =>
    Cause.hasInterruptsOnly(cause)
      ? Effect.interrupt
      : Effect.logWarning(message, { ...fields, cause });

interface WatchTarget {
  readonly thread: ProjectionStore.ProjectionThreadPullRequests;
  readonly link: ThreadPullRequestLink;
  readonly watch: ThreadPullRequestWatch;
}

interface WatchGroup {
  readonly key: string;
  readonly targets: ReadonlyArray<WatchTarget>;
  readonly fingerprint: string;
}

interface PendingRemarks {
  readonly failures: number;
  readonly startedAt: number;
  readonly fingerprint: string;
  readonly next: ProviderRemarkCursor;
  readonly seen: Set<string>;
  readonly comments: Map<string, PullRequestComment>;
  readonly reviewThreads: ProviderChangeRequestActivity["reviewThreads"];
}

interface LastRead {
  readonly pending?: PendingRemarks;
  readonly deferredThrough?: number;
  readonly at: number;
  readonly fingerprint: string;
  readonly inFlight: boolean;
  readonly pendingChecks?: string;
  readonly remarksComplete: boolean;
  readonly watches: ReadonlySet<string>;
  readonly status: string | null;
  readonly remarks: string | null;
}

interface ReadPlan {
  readonly detail: boolean;
  readonly activity: boolean;
}

interface Wake {
  readonly text: string;
  readonly notification: OrchestrationV2Notification;
  readonly includesRemarks?: boolean;
}

/** A wake a pass holds back so each thread gets one for everything the pass found. */
interface HeldWake {
  readonly groupKey: string;
  readonly target: WatchTarget;
  readonly next: ThreadPullRequestWatch | null;
  readonly endedWatch?: ThreadPullRequestWatch;
  readonly wake: Wake;
  readonly reason?: WatchEndReason;
}

const watchKey = ({ thread, watch }: WatchTarget) => `${thread.id} ${watch.startedAt}`;

type WatchEndReason =
  | "merged"
  | "closed"
  | "unreadable"
  | "comment-limit"
  | "settled"
  | "moved"
  | "subagent"
  | "stopped";

interface WatchLife {
  readonly threadId: string;
  readonly pullRequest: string;
  readonly startedAt: number;
  readonly headSha: string | null;
  readonly pushedAt: number;
  readonly longestQuietMs: number;
  readonly wakes: number;
  readonly reads: number;
}

const lifeKeyOf = (threadId: string, link: ThreadPullRequestLink, watch: ThreadPullRequestWatch) =>
  `${threadId} ${threadPullRequestKeyOf(link)} ${watch.startedAt}`;
const lifeKey = ({ thread, link, watch }: WatchTarget) => lifeKeyOf(thread.id, link, watch);

const minutes = (ms: number) => Math.max(0, Math.round(ms / 60_000));

const snapshotFingerprint = ({ link }: WatchTarget) => {
  const snapshot = link.snapshot;
  return snapshot === null
    ? ""
    : [
        snapshot.state,
        snapshot.updatedAt,
        snapshot.checksState,
        snapshot.mergeability,
        snapshot.rebaseRequired,
        snapshot.reviewDecision,
        snapshot.isDraft,
      ].join(" ");
};

const checksFingerprint = (checks: PullRequestDetail["checks"]) =>
  checks
    .map(({ name, status, required }) => JSON.stringify([name, status, required]))
    .sort()
    .join("\n");

function planRead(
  group: WatchGroup,
  last: LastRead | undefined,
  fingerprint: ProviderChangeRequestWatchFingerprint | null,
  now: number,
): ReadPlan {
  if (last === undefined || group.targets.some((target) => !last.watches.has(watchKey(target)))) {
    return { detail: true, activity: true };
  }
  // Nothing on the host changes when the no-checks deadline passes, or when a push to another
  // branch clears a watch's answer, so either alone prompts a read.
  if (
    group.targets.some(
      ({ watch: { inbox } }) =>
        inbox &&
        (inbox.interrupted ||
          (!inbox.notifiedAt && inbox.followUpAt && Date.parse(inbox.followUpAt) <= now)),
    )
  ) {
    return { detail: true, activity: true };
  }
  const checksDue = group.targets.some(
    ({ watch }) =>
      watch.checksPending === undefined ||
      (watch.checksAwaitedSince != null &&
        now - Date.parse(watch.checksAwaitedSince) >= PULL_REQUEST_WATCH_NO_CHECKS_MS),
  );
  if (fingerprint === null) {
    const read =
      last.inFlight ||
      !last.remarksComplete ||
      last.fingerprint !== group.fingerprint ||
      now - last.at >= QUIET_REREAD_MS;
    return { detail: read || checksDue, activity: read };
  }
  const activity =
    last.remarks !== fingerprint.remarks ||
    !last.remarksComplete ||
    now - last.at >= FINGERPRINT_REREAD_MS;
  return {
    detail:
      activity ||
      checksDue ||
      last.status !== fingerprint.status ||
      (last.inFlight && fingerprint.coversDetail !== true),
    activity,
  };
}

// A push can supersede a read even when the previous push already cleared the checks.
const checksBeforeOf = ({ watch }: WatchTarget) => ({
  ...(watch.checksPending !== undefined && { checksPendingBefore: watch.checksPending }),
  ...(watch.pushedAt !== undefined && { pushedAtBefore: watch.pushedAt }),
});

function watchesEqual(left: ThreadPullRequestWatch, right: ThreadPullRequestWatch): boolean {
  return (
    left.startedAt === right.startedAt &&
    left.headSha === right.headSha &&
    left.failedChecks.join("\n") === right.failedChecks.join("\n") &&
    left.passed === right.passed &&
    left.passedChecks.join("\n") === right.passedChecks.join("\n") &&
    (left.owedChecks ?? []).join("\n") === (right.owedChecks ?? []).join("\n") &&
    (left.awaitingApproval ?? []).join("\n") === (right.awaitingApproval ?? []).join("\n") &&
    (left.approvalAnnounced ?? false) === (right.approvalAnnounced ?? false) &&
    left.remarksThrough === right.remarksThrough &&
    left.remarkIds.join("\n") === right.remarkIds.join("\n") &&
    left.conflicting === right.conflicting &&
    left.rebaseRequired === right.rebaseRequired &&
    left.mergeQueueRemovalId === right.mergeQueueRemovalId &&
    left.wakes === right.wakes &&
    left.awaitingBaseline === right.awaitingBaseline &&
    left.checksAwaitedSince === right.checksAwaitedSince &&
    left.checksPending === right.checksPending &&
    left.until === right.until &&
    (left.inbox === right.inbox || JSON.stringify(left.inbox) === JSON.stringify(right.inbox))
  );
}

export class PullRequestWatchReactor extends Context.Service<
  PullRequestWatchReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly sweep: Effect.Effect<void>;
  }
>()("t3/orchestration-v2/PullRequestWatchReactor") {}

export class PullRequestWatchSource extends Context.Service<
  PullRequestWatchSource,
  Pick<
    PullRequestService.PullRequestService["Service"],
    | "detail"
    | "activity"
    | "threadComments"
    | "checks"
    | "pollsChecks"
    | "watchFingerprint"
    | "invalidate"
    | "changes"
    | "withSharedProjectReads"
  >
>()("t3/orchestration-v2/PullRequestWatchReactor/PullRequestWatchSource") {}

const defaultInboxSettings: PullRequestTrackingSettings = {
  autoTrack: false,
  followUpDays: 4,
  labels: {},
};

/** @public */
export const makeWithSource = Effect.fn("PullRequestWatchReactor.makeWithSource")(function* (
  pullRequests: PullRequestWatchSource["Service"],
  settingsFor: (
    project: ProjectId,
    repository: string,
    branch: string,
  ) => Effect.Effect<PullRequestTrackingSettings> = () => Effect.succeed(defaultInboxSettings),
) {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const random = yield* SecureRandom.SecureRandom;
  const bootedAt = yield* Clock.currentTimeMillis;
  const lives = new Map<string, WatchLife>();

  const lifeOf = (target: WatchTarget): WatchLife => {
    const existing = lives.get(lifeKey(target));
    if (existing !== undefined) return existing;
    const startedAt = Date.parse(target.watch.startedAt);
    const life: WatchLife = {
      threadId: target.thread.id,
      pullRequest: threadPullRequestKeyOf(target.link),
      startedAt,
      headSha: target.watch.headSha,
      pushedAt: startedAt,
      longestQuietMs: 0,
      wakes: 0,
      reads: 0,
    };
    lives.set(lifeKey(target), life);
    return life;
  };
  const woke = (target: WatchTarget) =>
    Effect.sync(() => {
      const life = lifeOf(target);
      lives.set(lifeKey(target), { ...life, wakes: life.wakes + 1 });
    });

  const reportEnd = Effect.fn("PullRequestWatchReactor.reportEnd")(function* (
    key: string,
    life: WatchLife,
    reason: WatchEndReason,
  ) {
    lives.delete(key);
    const now = yield* Clock.currentTimeMillis;
    const quietMs = now - life.pushedAt;
    yield* Effect.logInfo("pull request watch ended", {
      threadId: life.threadId,
      pullRequest: life.pullRequest,
      reason,
      minutes: minutes(now - life.startedAt),
      quietMinutes: minutes(quietMs),
      longestQuietMinutes: minutes(Math.max(life.longestQuietMs, quietMs)),
      wakes: life.wakes,
      reads: life.reads,
      partial: life.startedAt < bootedAt,
    });
  });
  const ended = (target: WatchTarget, reason: WatchEndReason) =>
    Effect.suspend(() => reportEnd(lifeKey(target), lifeOf(target), reason));

  const readFailures = new Map<string, number>();
  /** The last sweep's groups, whose pull requests get host change feeds. */
  let currentGroups: ReadonlyArray<WatchGroup> = [];
  // A pass reads watches and records new ones, so passes must not overlap.
  const passes = Semaphore.makeUnsafe(1);
  const lastReads = new Map<string, LastRead>();
  /**
   * Each thread's merge and close commands, by item, with the pull requests each names. One counts
   * while it runs and, if it succeeded, until the read at its end is done.
   */
  const agentEnds = new Map<ThreadId, Map<string, ReadonlySet<number> | "any">>();
  // The agent needs no wake for a merge or close it made itself. Anything ending later, as a
  // `--auto` merge does, is news.
  const endedByAgent = (target: WatchTarget) =>
    [...(agentEnds.get(target.thread.id)?.values() ?? [])].some(
      (named) => named === "any" || named.has(target.link.number),
    );
  const threadTails = new Map<
    string,
    {
      readonly fetchedAt: number;
      readonly visibleThrough: number;
      readonly tails: ReadonlyMap<
        string,
        { readonly count: number; readonly comments: ReadonlyArray<PullRequestComment> }
      >;
    }
  >();

  const identityOf = (link: ThreadPullRequestLink) => ({
    host: normalizeThreadPullRequestKey(link).host,
    repository: link.repository,
    number: link.number,
  });

  /**
   * The orchestrator applies this only while the same watch is on, so a stop or restart
   * that lands during the host read wins.
   */
  const record = Effect.fn("PullRequestWatchReactor.record")(function* (
    target: WatchTarget,
    next: ThreadPullRequestWatch | null,
    wake?: Wake,
    endedWatch?: ThreadPullRequestWatch,
    inboxNotice?: PullRequestInboxNotice,
    terminalSnapshot?: ThreadPullRequestSnapshot,
  ) {
    const uuid = yield* random.uuidV4();
    yield* engine.dispatch({
      type: "thread.pull-request-watch.sync",
      commandId: CommandId.make(`server:pr-watch:${target.thread.id}:${uuid}`),
      threadId: target.thread.id,
      ...identityOf(target.link),
      startedAt: target.watch.startedAt,
      watch: next,
      ...checksBeforeOf(target),
      ...(endedWatch === undefined ? {} : { endedWatch }),
      ...(inboxNotice && { inboxNotice }),
      ...(terminalSnapshot && { terminalSnapshot }),
      ...(wake === undefined
        ? {}
        : { wake: { ...wake, messageId: MessageId.make(`message:pr-watch:${uuid}`) } }),
    });
  });

  const giveUp = (target: WatchTarget, cause: Cause.Cause<PullRequestService.PullRequestError>) => {
    if (target.watch.inbox) {
      const inbox = target.watch.inbox;
      if (inbox.interrupted) return Effect.void;
      return Effect.flatMap(Clock.currentTimeMillis, (now) =>
        record(
          target,
          { ...target.watch, inbox: { ...inbox, interrupted: true } },
          undefined,
          undefined,
          {
            kind: "unavailable",
            at: DateTime.formatIso(DateTime.makeUnsafe(now)),
            summary: "Tracking interrupted. T3 will retry.",
            url: target.link.url,
          },
        ),
      );
    }
    const error = Option.getOrUndefined(Cause.findErrorOption(cause));
    // The message is the host's own setup instruction, never the subprocess output in `cause`.
    const unusable =
      error?._tag === "PullRequestUnavailableError" && error.reason !== "provider-unsupported"
        ? error.message
        : null;
    return record(target, null, {
      text:
        unusable === null
          ? `T3 Code stopped watching pull request #${target.link.number} (${target.link.url}) because it failed to read it from the host ${READ_FAILURE_LIMIT} times in a row. Check it yourself, and call watch_pull_request only if it is still open.`
          : `T3 Code stopped watching pull request #${target.link.number} (${target.link.url}) because the T3 Code server cannot use the host: ${unusable} Fix that on the server, then call watch_pull_request only if it is still open.`,
      notification: {
        source: { kind: "monitor" },
        outcome: "failed",
        summary: `#${target.link.number}: stopped watching, ${unusable === null ? "could not read it" : "host not set up on the server"}`,
      },
    }).pipe(
      Effect.tap(() => woke(target)),
      Effect.catch(() => record(target, null)),
      Effect.tap(() => ended(target, "unreadable")),
    );
  };

  const readRemarks = Effect.fn("PullRequestWatchReactor.readRemarks")(
    function* (
      key: string,
      reference: PullRequestRef,
      comments: ReadonlyArray<PullRequestComment>,
      reviewThreads: ProviderChangeRequestActivity["reviewThreads"],
      now: number,
      rereadMs: number,
    ) {
      const remarks = [...comments];
      const visibleThrough = remarks.reduce(
        (latest, comment) => Math.max(latest, Date.parse(comment.editedAt ?? comment.createdAt)),
        0,
      );
      const paginated = reviewThreads.filter((thread) => thread.nextCommentsCursor != null);
      const cached = threadTails.get(key);
      // All tails share one watermark, so newer visible remarks or a changed thread must
      // refresh the entire group before any remarks can advance it.
      const reuse =
        cached !== undefined &&
        now - cached.fetchedAt < rereadMs &&
        cached.visibleThrough === visibleThrough &&
        cached.tails.size === paginated.length &&
        paginated.every(
          (thread) => cached.tails.get(thread.id)?.count === (thread.commentCount ?? 0),
        );
      const tails = new Map<
        string,
        { count: number; comments: ReadonlyArray<PullRequestComment> }
      >();
      for (const thread of paginated) {
        let cursor = thread.nextCommentsCursor ?? null;
        const count = thread.commentCount ?? 0;
        let tail = reuse ? cached.tails.get(thread.id) : undefined;
        if (tail === undefined) {
          const comments = new Map<string, PullRequestComment>();
          const cursors = new Set<string>();
          let hidden = 0;
          while (cursor !== null) {
            if (cursors.has(cursor)) return null;
            cursors.add(cursor);
            const page: PullRequestThreadCommentsResult = yield* pullRequests.threadComments(
              {
                ...reference,
                threadId: thread.id,
                cursor,
              },
              "conversation",
            );
            for (const comment of page.comments) {
              comments.set(comment.id, {
                ...comment,
                kind: "review-comment",
                path: thread.path,
                reviewState: null,
              });
            }
            hidden += page.hiddenCount ?? 0;
            cursor = page.nextCursor;
          }
          if (thread.comments.length + comments.size + hidden < count) return null;
          tail = { count, comments: [...comments.values()] };
        }
        tails.set(thread.id, tail);
        remarks.push(...tail.comments);
      }
      threadTails.set(key, {
        fetchedAt: reuse ? cached.fetchedAt : now,
        visibleThrough,
        tails,
      });
      return remarks.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
    },
    (effect, key) =>
      effect.pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            // A retry must refresh every tail before advancing the shared remark watermark.
            if (Exit.isFailure(exit) || exit.value === null) threadTails.delete(key);
          }),
        ),
      ),
  );

  /** Wakes the current pass found, sent by `sendHeld` once every read of the pass is done. */
  let held: Array<HeldWake> = [];
  const hold = (wake: HeldWake) => Effect.sync(() => void held.push(wake));

  const sendOne = (item: HeldWake) =>
    record(item.target, item.next, item.wake, item.endedWatch).pipe(
      Effect.tap(() => woke(item.target)),
      Effect.tap(() => (item.reason === undefined ? Effect.void : ended(item.target, item.reason))),
      Effect.catchCause((cause) => {
        lastReads.delete(item.groupKey);
        return logFailure("pull request watch update failed", {
          threadId: item.target.thread.id,
          pullRequest: item.groupKey,
        })(cause);
      }),
    );

  const sendTogether = Effect.fn("PullRequestWatchReactor.sendTogether")(function* (
    items: readonly [HeldWake, ...ReadonlyArray<HeldWake>],
  ) {
    const [first, ...rest] = items;
    const uuid = yield* random.uuidV4();
    yield* engine.dispatch({
      type: "thread.pull-request-watch.sync",
      commandId: CommandId.make(`server:pr-watch:${first.target.thread.id}:${uuid}`),
      threadId: first.target.thread.id,
      ...identityOf(first.target.link),
      startedAt: first.target.watch.startedAt,
      watch: first.next,
      ...checksBeforeOf(first.target),
      ...(first.endedWatch === undefined ? {} : { endedWatch: first.endedWatch }),
      others: rest.map((item) => ({
        ...identityOf(item.target.link),
        startedAt: item.target.watch.startedAt,
        watch: item.next,
        ...checksBeforeOf(item.target),
        ...(item.endedWatch === undefined ? {} : { endedWatch: item.endedWatch }),
        ...(item.wake.includesRemarks === true ? { includesRemarks: true } : {}),
      })),
      wake: {
        ...combinePullRequestWatchWakes([first.wake, ...rest.map((item) => item.wake)]),
        ...(first.wake.includesRemarks === true ? { includesRemarks: true } : {}),
        sections: items.map(({ wake }) => ({
          text: wake.text,
          outcome: wake.notification.outcome,
          summary: wake.notification.summary,
        })),
        messageId: MessageId.make(`message:pr-watch:${uuid}`),
      },
    });
    yield* Effect.forEach(
      items,
      (item) =>
        woke(item.target).pipe(
          Effect.andThen(item.reason === undefined ? Effect.void : ended(item.target, item.reason)),
        ),
      { discard: true },
    );
  });

  const sendHeld = Effect.suspend(() => {
    const byThread = new Map<string, Array<HeldWake>>();
    for (const item of held) {
      byThread.set(item.target.thread.id, [...(byThread.get(item.target.thread.id) ?? []), item]);
    }
    held = [];
    return Effect.forEach(
      byThread.values(),
      ([first, ...rest]) =>
        rest.length === 0
          ? sendOne(first!)
          : // A watch that ended or moved during the pass fails the whole command; each then
            // goes on its own, as the orchestrator decides for it alone.
            sendTogether([first!, ...rest]).pipe(
              Effect.catchCauseIf(
                (cause) => !Cause.hasInterruptsOnly(cause),
                () => Effect.forEach([first!, ...rest], sendOne, { discard: true }),
              ),
            ),
      { discard: true },
    );
  });

  const finished = (
    groupKey: string,
    target: WatchTarget,
    detail: Pick<PullRequestDetail, "state" | "baseBranch" | "mergeCommitSha" | "mergedBy">,
  ) => {
    const reason = detail.state === "merged" ? "merged" : "closed";
    if (target.watch.inbox && target.link.snapshot?.state === "merged") {
      return record(target, null, undefined, undefined, undefined, target.link.snapshot).pipe(
        Effect.tap(() => ended(target, reason)),
      );
    }
    return endedByAgent(target)
      ? record(target, null).pipe(Effect.tap(() => ended(target, reason)))
      : hold({
          groupKey,
          target,
          next: null,
          wake: pullRequestWatchEndMessage({
            number: target.link.number,
            url: target.link.url,
            detail,
          }),
          reason,
        });
  };

  // A merged snapshot still gets one read, so the wake can name the merge commit.
  const endsWithoutRead = ({ thread }: WatchTarget): WatchEndReason | undefined =>
    thread.handoff?.state === "departed"
      ? "moved"
      : thread.settledOverride === "settled" || thread.settledAt !== null
        ? "settled"
        : thread.lineage.relationshipToParent === "subagent"
          ? "subagent"
          : undefined;

  const eachTarget = <E>(
    group: WatchGroup,
    step: (target: WatchTarget) => Effect.Effect<void, E>,
  ) =>
    Effect.forEach(group.targets, (target) =>
      step(target).pipe(
        Effect.as(true),
        Effect.catchCause((cause) => {
          lastReads.delete(group.key);
          return logFailure("pull request watch update failed", {
            threadId: target.thread.id,
            pullRequest: group.key,
          })(cause).pipe(Effect.as(false));
        }),
      ),
    ).pipe(Effect.map((landed) => landed.every(Boolean)));

  // A merged PR's watch holds its thread from settling, so it must not wait out the host.
  const endMergedSnapshots = (group: WatchGroup) => {
    const merged = group.targets.filter((target) => target.link.snapshot?.state === "merged");
    return eachTarget({ ...group, targets: merged }, (target) =>
      target.link.snapshot ? finished(group.key, target, target.link.snapshot) : Effect.void,
    ).pipe(
      Effect.as({ ...group, targets: group.targets.filter((target) => !merged.includes(target)) }),
    );
  };

  const referenceOf = (group: WatchGroup) => {
    const first = group.targets[0]!;
    return { projectId: first.thread.projectId, ...identityOf(first.link) };
  };

  const fingerprintOf = (group: WatchGroup) =>
    pullRequests.watchFingerprint(referenceOf(group)).pipe(
      Effect.catchCause(
        (cause): Effect.Effect<ProviderChangeRequestWatchFingerprint | null | "paused"> =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : providerFailureReason(cause) === "rate-limited"
              ? Effect.succeed("paused")
              : Effect.logDebug("pull request watch fingerprint failed", {
                  pullRequest: group.key,
                  cause,
                }).pipe(Effect.as(null)),
      ),
    );

  // Closing remarks can predate the watch cursor. Read the whole discussion once per PR.
  const closureDiscussion = Effect.fn("PullRequestWatchReactor.closureDiscussion")(
    function* (
      key: string,
      reference: PullRequestRef,
      now: number,
      first: ProviderChangeRequestActivity | undefined,
    ) {
      let page = first ?? (yield* pullRequests.activity(reference, "conversation"));
      if (page.reviewThreadsTruncated) return null;
      const threads = page.reviewThreads;
      const comments = [...page.comments];
      const cursors = new Set<string>();
      while (page.nextRemarks) {
        const key = [page.nextRemarks.commentsAfter, page.nextRemarks.reviewsAfter].join("\n");
        if (cursors.has(key) || cursors.size >= 20) return null;
        cursors.add(key);
        page = yield* pullRequests.activity(reference, page.nextRemarks);
        comments.push(...page.comments);
      }
      if (page.commentsTruncated && page.reviewThreadsTruncated !== false) return null;
      return yield* readRemarks(key, reference, comments, threads, now, 0);
    },
    Effect.orElseSucceed(() => null),
  );

  const readGroup = Effect.fn("PullRequestWatchReactor.readGroup")(function* (
    group: WatchGroup,
    fingerprint: ProviderChangeRequestWatchFingerprint | null,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const last = lastReads.get(group.key);
    const plan = planRead(group, last, fingerprint, now);
    if (!plan.detail) return;
    const newWatch =
      last === undefined || group.targets.some((target) => !last.watches.has(watchKey(target)));
    let pending = newWatch ? undefined : last.pending;
    const restart = last?.remarksComplete === false && !pending;
    if (newWatch || restart || (fingerprint !== null && last.remarks !== fingerprint.remarks)) {
      // A new watch or changed host remarks needs a fresh view of every tail.
      threadTails.delete(group.key);
    }
    const reference = referenceOf(group);
    // Invalidate cached reads before using the newer fingerprint; clients receive no notification.
    if (fingerprint !== null || restart) yield* pullRequests.invalidate({ reference });
    const [detailRead, activityRead] = yield* Effect.all(
      [
        Effect.exit(pullRequests.detail({ ...reference, allowStale: false })),
        Effect.exit(
          plan.activity
            ? pullRequests.activity(reference, pending?.next ?? "conversation").pipe(Effect.asSome)
            : Effect.succeed(Option.none<ProviderChangeRequestActivity>()),
        ),
      ],
      { concurrency: 2 },
    );
    if (Exit.isFailure(detailRead)) {
      if (Cause.hasInterruptsOnly(detailRead.cause))
        return yield* Effect.failCause(detailRead.cause);
      if (!pending) lastReads.delete(group.key);
      const unended = yield* endMergedSnapshots(group);
      if (unended.targets.length === 0) {
        readFailures.delete(group.key);
        return;
      }
      const reason = providerFailureReason(detailRead.cause);
      if (reason === "rate-limited") return;
      // Transport and host failures can outlast the failure limit; keep the watch for recovery.
      if (reason === "failed") {
        readFailures.delete(group.key);
        return yield* Effect.failCause(detailRead.cause);
      }
      const failures = (readFailures.get(group.key) ?? 0) + 1;
      readFailures.set(group.key, failures);
      if (
        failures >= READ_FAILURE_LIMIT &&
        (yield* eachTarget(unended, (target) => giveUp(target, detailRead.cause)))
      ) {
        readFailures.delete(group.key);
      }
      return yield* Effect.failCause(detailRead.cause);
    }
    readFailures.delete(group.key);
    const detail = detailRead.value;
    for (const target of group.targets) {
      const life = lifeOf(target);
      const headSha = detail.headSha ?? life.headSha;
      const pushed = life.headSha !== null && headSha !== life.headSha;
      lives.set(lifeKey(target), {
        ...life,
        headSha,
        reads: life.reads + 1,
        ...(pushed
          ? { pushedAt: now, longestQuietMs: Math.max(life.longestQuietMs, now - life.pushedAt) }
          : {}),
      });
    }
    if (detail.state !== "open") {
      lastReads.delete(group.key);
      const snapshot: ThreadPullRequestSnapshot = {
        additions: detail.additions,
        deletions: detail.deletions,
        changedFiles: detail.changedFiles,
        mergeability: detail.mergeability,
        reviewDecision: detail.reviewDecision,
        state: detail.state,
        title: detail.title,
        headBranch: detail.headBranch,
        baseBranch: detail.baseBranch,
        updatedAt: detail.updatedAt,
        syncedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
        isDraft: detail.isDraft,
        closedAt: detail.closedAt,
        mergedAt: detail.mergedAt,
        author: detail.author,
      };
      const comments =
        detail.state === "closed" && group.targets.some((t) => t.watch.inbox)
          ? yield* closureDiscussion(
              group.key,
              reference,
              now,
              Exit.isSuccess(activityRead) && !pending
                ? Option.getOrUndefined(activityRead.value)
                : undefined,
            )
          : null;
      return yield* eachTarget(group, (target) => {
        if (!target.watch.inbox) return finished(group.key, target, detail);
        const notice =
          snapshot.state === "closed"
            ? closedPullRequestNotice({ ...target.link, snapshot }, comments, now, detail.closedBy)
            : undefined;
        return record(target, null, undefined, undefined, notice, snapshot).pipe(
          Effect.tap(() => ended(target, notice ? "closed" : "merged")),
        );
      });
    }

    // A failed comments read leaves remarks incomplete, so the next pass reads them again;
    // checks, head and conflicts from the detail still reach the evaluator.
    const readFailed = (cause: Cause.Cause<PullRequestService.PullRequestError>) => {
      threadTails.delete(group.key);
      if (providerFailureReason(cause) === "rate-limited") return Effect.void;
      if (pending) {
        const failures = pending.failures + 1;
        pending = failures >= CURSOR_FAILURE_LIMIT ? undefined : { ...pending, failures };
      }
      return logFailure("pull request watch activity read failed", { pullRequest: group.key })(
        cause,
      );
    };
    if (Exit.isFailure(activityRead)) yield* readFailed(activityRead.cause);
    const page = Exit.isSuccess(activityRead)
      ? Option.getOrUndefined(activityRead.value)
      : undefined;
    let remarks: ReadonlyArray<PullRequestComment> | null = null;
    let reread = false;
    let deferredThrough = last?.deferredThrough;
    // Only top-level remarks have continuation cursors. Missing threads require a fresh read.
    if (page && (!page.commentsTruncated || page.reviewThreadsTruncated === false)) {
      const next = page.nextRemarks;
      const stamp = fingerprint?.remarks ?? group.fingerprint;
      if (next && !pending) {
        pending = {
          // Without a host date, only timestamps already seen before this scan are safe.
          startedAt: Math.max(page.remarksReadAt ?? 0, deferredThrough ?? 0),
          failures: 0,
          fingerprint: stamp,
          next,
          seen: new Set(),
          comments: new Map(),
          reviewThreads: page.reviewThreads,
        };
      }
      // A cycle invalidates the scan. A fresh prefix can give us a usable cursor again.
      const cursor = [next?.commentsAfter, next?.reviewsAfter].join("\n");
      if (next && pending?.seen.has(cursor)) {
        pending = undefined;
      } else if (pending) {
        // Inbox watches compare content even when an edit leaves the host timestamp unchanged.
        const since = group.targets.some(({ watch }) => watch.inbox)
          ? null
          : Math.min(...group.targets.map(({ watch }) => Date.parse(watch.remarksThrough)));
        for (const comment of page.comments) {
          if (since === null || Date.parse(comment.editedAt ?? comment.createdAt) >= since) {
            pending.comments.set(comment.id, comment);
          }
        }
        if (next) {
          pending.seen.add(cursor);
          pending = { ...pending, next, failures: 0 };
        }
      }
      if (!next) {
        const result = yield* Effect.exit(
          readRemarks(
            group.key,
            reference,
            pending ? [...pending.comments.values()] : page.comments,
            pending?.reviewThreads ?? page.reviewThreads,
            now,
            fingerprint === null ? QUIET_REREAD_MS : FINGERPRINT_REREAD_MS,
          ),
        );
        if (Exit.isFailure(result)) yield* readFailed(result.cause);
        else if (result.value === null) pending = undefined;
        else remarks = result.value;
        if (pending && remarks) {
          // A newer tail must not advance past an edit to a page read in an earlier sweep.
          const { startedAt } = pending;
          const snapshot = remarks.filter((comment) => {
            const at = Date.parse(comment.editedAt ?? comment.createdAt);
            if (at <= startedAt) return true;
            deferredThrough = Math.max(deferredThrough ?? 0, at);
            return false;
          });
          reread = snapshot.length !== remarks.length || pending.fingerprint !== stamp;
          remarks = snapshot;
          pending = undefined;
        }
      }
    }
    // A fresh host read can still show the commit before the push. Leave those watches
    // unread so the next pass also fetches any remarks they missed.
    const targets = group.targets.filter(
      ({ watch }) =>
        watch.pushedAt === undefined ||
        watch.headSha === null ||
        (detail.headSha !== undefined && detail.headSha !== watch.headSha) ||
        now - Date.parse(watch.pushedAt) >= PUSH_GRACE_MS,
    );
    const running = detail.checks.some((check) => check.status === "pending");
    lastReads.set(group.key, {
      ...(pending && { pending }),
      ...(deferredThrough !== undefined && { deferredThrough }),
      at:
        plan.activity || last === undefined
          ? (threadTails.get(group.key)?.fetchedAt ?? now)
          : last.at,
      fingerprint: group.fingerprint,
      inFlight: detail.mergeability === "unknown" || running,
      ...(running &&
        pullRequests.pollsChecks(detail.provider) && {
          pendingChecks: checksFingerprint(detail.checks),
        }),
      remarksComplete: plan.activity
        ? remarks !== null && !reread
        : (last?.remarksComplete ?? false),
      watches: new Set(targets.map(watchKey)),
      status: fingerprint?.status ?? null,
      remarks: fingerprint?.remarks ?? null,
    });
    const settings = targets.some(
      ({ watch }) =>
        watch.inbox && !watch.inbox.once && (!detail.isDraft || watch.inbox.followUpAt),
    )
      ? yield* settingsFor(
          reference.projectId,
          `${reference.host}/${reference.repository}`.toLowerCase(),
          detail.baseBranch,
        )
      : defaultInboxSettings;
    yield* eachTarget({ ...group, targets }, (target) => {
      if (target.watch.inbox) {
        const { next, notice } = evaluatePullRequestInbox({
          watch: target.watch,
          detail,
          remarks,
          now,
          settings,
        });
        if (notice && target.watch.inbox.once) return record(target, null, undefined, next, notice);
        return !notice && watchesEqual(next, target.watch)
          ? Effect.void
          : record(target, next, undefined, undefined, notice);
      }
      const report = evaluatePullRequestWatch(target.watch, detail, remarks, now);
      if (report.changes.length > 0) {
        const wake = {
          ...pullRequestWatchMessage({
            number: target.link.number,
            url: target.link.url,
            baseBranch: detail.baseBranch,
            headSha: report.next.headSha,
            report,
          }),
          includesRemarks: report.changes.some((change) => change.kind === "remarks"),
        };
        // An ending watch keeps what this pass saw, so watching again starts from it.
        return hold(
          report.exhausted
            ? {
                groupKey: group.key,
                target,
                next: null,
                endedWatch: report.next,
                wake,
                reason: "comment-limit",
              }
            : { groupKey: group.key, target, next: report.next, wake },
        );
      }
      return watchesEqual(report.next, target.watch) ? Effect.void : record(target, report.next);
    });
  });

  const pollChecks = Effect.fn("PullRequestWatchReactor.pollChecks")(function* (group: WatchGroup) {
    const last = lastReads.get(group.key);
    if (
      last?.pendingChecks === undefined ||
      !group.targets.some(({ watch }) => watch.checksPending)
    )
      return;
    // GitLab's fingerprint sees pipeline changes before its cached detail and checks expire.
    if (last.status !== null) {
      const fingerprint = yield* fingerprintOf(group);
      if (fingerprint === "paused" || fingerprint?.status === last.status) return;
      if (fingerprint !== null) return yield* readGroup(group, fingerprint);
    }
    const reference = referenceOf(group);
    const result = yield* pullRequests.checks(reference);
    if (
      !result ||
      (result.state === "open" && checksFingerprint(result.checks) === last.pendingChecks)
    )
      return;
    // Check results carry no head SHA. Confirm the transition against fresh detail before waking.
    yield* pullRequests.invalidate({ reference });
    yield* readGroup(group, null);
  });

  const inBackgroundVcs = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(VcsProcess.Background, true),
      Effect.provideService(VcsProcess.BackgroundGitWork, true),
    );
  const runPass = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    passes.withPermit(inBackgroundVcs(effect));

  // Each trigger names its own span.
  const pass = Effect.fnUntraced(function* (trigger: "sweep" | "checks" | { pullRequest: string }) {
    if (
      trigger === "checks" &&
      !lastReads.values().some((read) => read.pendingChecks !== undefined)
    ) {
      return;
    }
    held = [];
    const threads = yield* projections.getThreadsWithPullRequests();
    const targets = threads.flatMap((thread) =>
      visibleThreadPullRequests(thread.pullRequests ?? []).flatMap((link) =>
        link.watch === undefined ||
        (typeof trigger === "object" && threadPullRequestKeyOf(link) !== trigger.pullRequest)
          ? []
          : [{ thread, link, watch: link.watch }],
      ),
    );
    if (trigger === "sweep") {
      const present = new Set(targets.map(lifeKey));
      yield* Effect.forEach(
        [...lives].filter(([key]) => !present.has(key)),
        ([key, life]) => reportEnd(key, life, "stopped"),
        { discard: true },
      );
    }
    const byPullRequest = new Map<string, Array<WatchTarget>>();
    const ending: Array<readonly [WatchTarget, WatchEndReason]> = [];
    for (const target of targets) {
      // Group by project because checkout access differs; one failure must not end another project's watches.
      const key = `${target.thread.projectId} ${threadPullRequestKeyOf(target.link)}`;
      if (trigger === "checks") {
        const last = lastReads.get(key);
        if (last?.pendingChecks === undefined || !last.watches.has(watchKey(target))) continue;
      }
      lifeOf(target);
      const reason = endsWithoutRead(target);
      if (reason !== undefined) {
        ending.push([target, reason]);
        continue;
      }
      // The watch must survive a failed handoff, but it cannot wake the source during the move.
      if (target.thread.handoff?.state === "departing") continue;
      byPullRequest.set(key, [...(byPullRequest.get(key) ?? []), target]);
    }
    const groups = [...byPullRequest].map(([key, members]): WatchGroup => ({
      key,
      targets: members,
      fingerprint: [...new Set(members.map(snapshotFingerprint))].toSorted().join("\n"),
    }));
    if (trigger === "sweep") {
      currentGroups = groups;
      for (const cache of [readFailures, lastReads, threadTails]) {
        for (const key of cache.keys()) if (!byPullRequest.has(key)) cache.delete(key);
      }
    }
    yield* Effect.forEach(
      ending,
      ([target, reason]) =>
        record(target, null).pipe(
          Effect.tap(() => ended(target, reason)),
          Effect.catchCause(
            logFailure("pull request watch stop failed", {
              threadId: target.thread.id,
              pullRequest: threadPullRequestKeyOf(target.link),
            }),
          ),
        ),
      { discard: true },
    );
    if (trigger === "checks") {
      yield* Effect.forEach(
        groups,
        (group) =>
          pollChecks(group).pipe(
            Effect.catchCause(
              logFailure("pull request watch checks failed", { pullRequest: group.key }),
            ),
          ),
        { concurrency: GROUP_READS, discard: true },
      );
      return yield* sendHeld;
    }
    // Every fingerprint is asked for at once so the host can batch them, and each group reads
    // as soon as its own answer lands rather than waiting on the slowest host.
    const reads = yield* Semaphore.make(GROUP_READS);
    yield* Effect.forEach(
      groups,
      (group) =>
        // The host just reported a change, so a cached fingerprint may predate it.
        (trigger === "sweep"
          ? Effect.void
          : pullRequests.invalidate({ reference: referenceOf(group) })
        ).pipe(
          Effect.andThen(fingerprintOf(group)),
          Effect.tap((fingerprint) => {
            const last = lastReads.get(group.key);
            // Open pull request views refresh only when the host state moved.
            return trigger !== "sweep" &&
              fingerprint !== null &&
              fingerprint !== "paused" &&
              (last === undefined ||
                last.status !== fingerprint.status ||
                last.remarks !== fingerprint.remarks)
              ? pullRequests.invalidate({ reference: referenceOf(group) }, { notifyReaders: true })
              : Effect.void;
          }),
          Effect.flatMap((fingerprint) =>
            fingerprint === "paused"
              ? endMergedSnapshots(group).pipe(Effect.asVoid)
              : reads.withPermit(
                  readGroup(group, fingerprint).pipe(
                    Effect.catchCause(
                      logFailure("pull request watch check failed", { pullRequest: group.key }),
                    ),
                  ),
                ),
          ),
        ),
      { concurrency: "unbounded", discard: true },
    );
    yield* sendHeld;
  }, runPass);

  const sweepPass = pass("sweep").pipe(
    Effect.catchCause(logFailure("pull request watch sweep failed", {})),
    Effect.withSpan("PullRequestWatchReactor.sweep"),
  );
  // Each watched pull request resolves its project, so one sweep reads the project list once.
  const sweep = pullRequests.withSharedProjectReads(sweepPass);

  const pullRequestOf = (group: WatchGroup) => threadPullRequestKeyOf(group.targets[0]!.link);

  const readOnChange = (pullRequest: string) =>
    pass({ pullRequest }).pipe(
      Effect.catchCause(logFailure("pull request watch change read failed", { pullRequest })),
      Effect.withSpan("PullRequestWatchReactor.readOnChange"),
    );

  // A full read, since an unchanged fingerprint or snapshot would otherwise skip the detail.
  const readThreadWatches = (threadId: ThreadId) =>
    projections.getThreadsWithPullRequests(threadId).pipe(
      Effect.flatMap((threads) =>
        Effect.forEach(
          threads.flatMap((thread) =>
            visibleThreadPullRequests(thread.pullRequests ?? [])
              .filter((link) => link.watch !== undefined)
              .map((link) => [thread.projectId, threadPullRequestKeyOf(link)] as const),
          ),
          ([projectId, pullRequest]) =>
            // After any pass in flight, which could record a read from before the merge.
            passes
              .withPermit(Effect.sync(() => lastReads.delete(`${projectId} ${pullRequest}`)))
              .pipe(Effect.andThen(readOnChange(pullRequest))),
          { discard: true },
        ),
      ),
      Effect.catchCause(logFailure("pull request watch read after a merge failed", { threadId })),
    );

  const start: PullRequestWatchReactor["Service"]["start"] = Effect.fn(
    "PullRequestWatchReactor.start",
  )(function* () {
    // Reading a thread's watches as its agent's merge or close ends lets them end at once.
    const agentReads = yield* FiberMap.make<string>();
    const finished = new Set<string>();
    yield* forkParked(
      Stream.runForEach(engine.streamReactorEvents("withTurnItems"), (event) => {
        if (event.type === "run.updated") {
          // A run can stop before its command reports that it ended.
          const commands = agentEnds.get(event.threadId);
          if (commands === undefined || !isTerminalRunStatus(event.payload.status)) {
            return Effect.void;
          }
          for (const id of commands.keys()) if (!finished.has(id)) commands.delete(id);
          if (commands.size === 0) agentEnds.delete(event.threadId);
          return Effect.void;
        }
        if (event.type !== "turn-item.updated") return Effect.void;
        const item = event.payload;
        if (finished.has(item.id)) return Effect.void;
        const closes =
          item.type === "command_execution"
            ? isChangeRequestCloseCommand(item.input)
              ? changeRequestsClosedBy(item.input)
              : undefined
            : item.type === "dynamic_tool"
              ? changeRequestsMergedByTool(item.toolName, item.input)
              : undefined;
        if (closes === undefined) {
          // An update can reveal `auto` after an earlier one, without the input, counted it.
          const commands = agentEnds.get(event.threadId);
          if (commands?.delete(item.id) === true && commands.size === 0) {
            agentEnds.delete(event.threadId);
          }
          return Effect.void;
        }
        const commands = agentEnds.get(event.threadId) ?? new Map();
        agentEnds.set(event.threadId, commands);
        commands.set(item.id, closes);
        if (isOrchestrationV2WorkActive(item.status)) return Effect.void;
        finished.add(item.id);
        const done = Effect.sync(() => {
          commands.delete(item.id);
          if (commands.size === 0 && agentEnds.get(event.threadId) === commands) {
            agentEnds.delete(event.threadId);
          }
        });
        // Some providers report a command that failed as completed.
        return Effect.andThen(
          item.status === "completed" &&
            !(item.type === "command_execution"
              ? commandIndicatesFailure(item)
              : item.type === "dynamic_tool" &&
                compactDynamicToolOutput(item.output, item.toolName)?.isError === true)
            ? Effect.void
            : done,
          FiberMap.run(
            agentReads,
            item.id,
          )(readThreadWatches(event.threadId).pipe(Effect.ensuring(done))),
        );
      }).pipe(Effect.catchCause(logFailure("pull request watch command stream failed", {}))),
    );
    // One feed per pull request: the host keeps one subscription per pull request and account.
    const feeds = yield* FiberMap.make<string>();
    const follow = Effect.gen(function* () {
      const wanted = new Map(currentGroups.map((group) => [pullRequestOf(group), group]));
      const stale = Array.from(feeds, ([pullRequest]) => pullRequest).filter(
        (pullRequest) => !wanted.has(pullRequest),
      );
      yield* Effect.forEach(stale, (pullRequest) => FiberMap.remove(feeds, pullRequest), {
        discard: true,
      });
      for (const [pullRequest, group] of wanted) {
        if (yield* FiberMap.has(feeds, pullRequest)) continue;
        // An ended feed restarts here, so a host that refused it is asked again each sweep.
        const feed = yield* inBackgroundVcs(pullRequests.changes(referenceOf(group)));
        yield* FiberMap.run(
          feeds,
          pullRequest,
        )(
          inBackgroundVcs(
            feed.pipe(
              // A review sends an event per comment; those landing during a read make one more.
              Stream.buffer({ capacity: 1, strategy: "sliding" }),
              Stream.runForEach(() => readOnChange(pullRequest)),
            ),
          ),
        );
      }
    });
    // A watch's first read is its baseline, so it reads now: CI that finishes before the next
    // sweep would otherwise be taken as old news and never wake the thread. A push or rerun
    // clears a watch's checks answer, and its queued wakes wait for the read that sets it again.
    yield* forkParked(
      Stream.runForEach(engine.streamReactorEvents("lifecycle"), (event) => {
        if (event.type !== "thread.pull-request-synced") return Effect.void;
        const unread = visibleThreadPullRequests(event.payload.pullRequests ?? []).flatMap((link) =>
          link.watch === undefined ||
          (lives.has(lifeKeyOf(event.threadId, link, link.watch)) &&
            link.watch.checksPending !== undefined)
            ? []
            : [threadPullRequestKeyOf(link)],
        );
        return Effect.forEach(new Set(unread), readOnChange, { discard: true });
      }).pipe(Effect.catchCause(logFailure("pull request watch event stream failed", {}))),
    );
    yield* forkParked(
      pullRequests
        .withSharedProjectReads(pass("checks"))
        .pipe(
          Effect.catchCause(logFailure("pull request watch checks pass failed", {})),
          Effect.withSpan("PullRequestWatchReactor.checks"),
          Effect.delay(CHECKS_INTERVAL),
          Effect.forever,
        ),
    );
    yield* forkParked(
      // Feeds resolve their projects inside the sweep's shared reads, before they fork.
      pullRequests
        .withSharedProjectReads(Effect.andThen(sweepPass, follow))
        .pipe(Effect.repeat(Schedule.spaced(`${SWEEP_MINUTES} minutes`)), Effect.asVoid),
    );
  });

  return { start, sweep } satisfies PullRequestWatchReactor["Service"];
});

/** @public */
export const makeFromSource = Effect.flatMap(PullRequestWatchSource, makeWithSource);

/** @public */
export const make = Effect.gen(function* () {
  const context = yield* Effect.context<Effect.Services<ReturnType<typeof resolveInboxSettings>>>();
  return yield* makeWithSource(
    yield* PullRequestService.PullRequestService,
    (project, repository, branch) =>
      resolveInboxSettings(project, repository, branch).pipe(Effect.provide(context)),
  );
});

export const layer = Layer.effect(PullRequestWatchReactor, make);
