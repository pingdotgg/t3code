import {
  type EnvironmentId,
  type PullRequestRefreshEvent,
  type PullRequestRefreshScope,
  type PullRequestRefreshSignal,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  type EnvironmentRpcStreamFailure,
  subscribe,
  subscribeDynamicWithSession,
} from "../rpc/client.ts";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { querySession } from "../rpc/session.ts";
import { followStreamInEnvironment } from "./runtime.ts";
import * as SharedSubscriptions from "./sharedSubscriptions.ts";

export type PullRequestRefreshError = EnvironmentRpcStreamFailure<
  typeof WS_METHODS.pullRequestsSubscribeRefreshes
>;

export type LinkedThreadRefreshError = EnvironmentRpcStreamFailure<
  typeof WS_METHODS.pullRequestsSubscribeLinkedThreadRefreshes
>;

const PULL_REQUEST_REFRESH_LOG_LIMIT = 64;

export interface PullRequestRefreshLog {
  readonly latestRevision: number;
  readonly evictedRevision: number;
  readonly lastSignal: PullRequestRefreshEvent | undefined;
  readonly events: ReadonlyArray<PullRequestRefreshEvent>;
}

export const EMPTY_PULL_REQUEST_REFRESH_LOG: PullRequestRefreshLog = {
  latestRevision: 0,
  evictedRevision: 0,
  lastSignal: undefined,
  events: [],
};

function normalizePullRequestRefreshSignal(
  signal: PullRequestRefreshSignal,
): PullRequestRefreshEvent {
  return typeof signal === "number" ? { revision: signal } : signal;
}

function samePullRequestRefreshScope(
  left: PullRequestRefreshScope | undefined,
  right: PullRequestRefreshScope | undefined,
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  if (left.projectId !== right.projectId) return false;
  const leftProjectIds = left.projectIds;
  const rightProjectIds = right.projectIds;
  if (leftProjectIds !== rightProjectIds) {
    if (
      leftProjectIds === undefined ||
      rightProjectIds === undefined ||
      leftProjectIds.length !== rightProjectIds.length ||
      leftProjectIds.some((id, index) => id !== rightProjectIds[index])
    ) {
      return false;
    }
  }
  const leftRepos = left.repositories;
  const rightRepos = right.repositories;
  if (leftRepos !== rightRepos) {
    if (
      leftRepos === undefined ||
      rightRepos === undefined ||
      leftRepos.length !== rightRepos.length ||
      leftRepos.some(
        (repo, index) =>
          repo.host !== rightRepos[index]?.host ||
          repo.repository !== rightRepos[index]?.repository,
      )
    ) {
      return false;
    }
  }
  const leftRef = left.reference;
  const rightRef = right.reference;
  if (leftRef === rightRef) return true;
  if (leftRef === undefined || rightRef === undefined) return false;
  return (
    leftRef.projectId === rightRef.projectId &&
    leftRef.host === rightRef.host &&
    leftRef.repository === rightRef.repository &&
    leftRef.number === rightRef.number
  );
}

export function appendPullRequestRefreshLog(
  log: PullRequestRefreshLog,
  signal: PullRequestRefreshSignal,
): PullRequestRefreshLog {
  const raw = normalizePullRequestRefreshSignal(signal);
  // Some streams seed revision 0 before the first real refresh; preserve baseline 0 without fabricating revision 1.
  if (raw.revision === 0 && log.lastSignal === undefined && log.latestRevision === 0) {
    return log;
  }
  const previousSignal = log.lastSignal;
  // Quiet reconnect replays the same raw server signal; ignore it so mounted queries do not refetch.
  if (
    previousSignal !== undefined &&
    raw.revision === previousSignal.revision &&
    raw.streamId === previousSignal.streamId &&
    raw.reason === previousSignal.reason &&
    samePullRequestRefreshScope(raw.scope, previousSignal.scope)
  ) {
    return log;
  }
  // An initial signal past revision 1, stream generation change, revision gap, or reset means
  // earlier scopes may have been missed.
  const missedIntermediate =
    previousSignal === undefined
      ? raw.revision > 1
      : raw.streamId !== previousSignal.streamId ||
        raw.revision <= previousSignal.revision ||
        raw.revision > previousSignal.revision + 1;
  const nextRevision = raw.revision > log.latestRevision ? raw.revision : log.latestRevision + 1;
  const recorded: PullRequestRefreshEvent = missedIntermediate
    ? { revision: nextRevision }
    : nextRevision === raw.revision
      ? raw
      : { ...raw, revision: nextRevision };
  if (log.events.length >= PULL_REQUEST_REFRESH_LOG_LIMIT) {
    const dropCount = log.events.length - PULL_REQUEST_REFRESH_LOG_LIMIT + 1;
    const dropped = log.events[dropCount - 1];
    return {
      latestRevision: nextRevision,
      evictedRevision:
        dropped === undefined
          ? log.evictedRevision
          : Math.max(log.evictedRevision, dropped.revision),
      lastSignal: raw,
      events: [...log.events.slice(dropCount), recorded],
    };
  }
  return {
    latestRevision: nextRevision,
    evictedRevision: log.evictedRevision,
    lastSignal: raw,
    events: [...log.events, recorded],
  };
}

/**
 * An environment's pull request refreshes; one server subscription per environment, however
 * many reads watch it.
 */
export class PullRequestRefreshes extends Context.Service<
  PullRequestRefreshes,
  {
    /** Every scoped refresh signal so far, folded into one log per environment. */
    readonly logs: (
      environmentId: EnvironmentId,
    ) => Stream.Stream<PullRequestRefreshLog, PullRequestRefreshError>;
    /** The log's latest revision; each new one says forge-backed reads made before it may be stale. */
    readonly changes: (
      environmentId: EnvironmentId,
    ) => Stream.Stream<number, PullRequestRefreshError>;
    /**
     * Thread links changed, keyed by session so a restarted server's revisions read as new;
     * only servers with `linkedThreadRefreshes` send these.
     */
    readonly linkedThreadChanges: (
      environmentId: EnvironmentId,
    ) => Stream.Stream<string, LinkedThreadRefreshError>;
  }
>()("@t3tools/client-runtime/state/pullRequestRefreshes") {}

// Matches the atom TTL these subscriptions had before they were shared.
const IDLE_TIME_TO_LIVE = "5 minutes";

const make = Effect.gen(function* () {
  const logs = yield* SharedSubscriptions.make({
    lookup: (environmentId: EnvironmentId) =>
      Stream.suspend(() =>
        followStreamInEnvironment(
          environmentId,
          subscribe(WS_METHODS.pullRequestsSubscribeRefreshes, { scoped: true }),
        ),
      ).pipe(
        Stream.mapAccum(
          () => EMPTY_PULL_REQUEST_REFRESH_LOG,
          (log, signal) => {
            const next = appendPullRequestRefreshLog(log, signal);
            return [next, [next]] as const;
          },
        ),
      ),
    idleTimeToLive: IDLE_TIME_TO_LIVE,
  });
  const linkedThreadChanges = yield* SharedSubscriptions.make({
    lookup: (environmentId: EnvironmentId) =>
      Stream.suspend(() =>
        followStreamInEnvironment(
          environmentId,
          subscribeDynamicWithSession(WS_METHODS.pullRequestsSubscribeLinkedThreadRefreshes, () =>
            Effect.succeed({}),
          ),
        ),
      ).pipe(
        // The query already refreshes on a missed probe. Only reset deduplication
        // for the next signal, or both subscriptions will trigger the same read.
        Stream.mapEffect(([session, revision]) => {
          const query = querySession(session);
          return Effect.map(
            query.revision ? SubscriptionRef.get(query.revision) : Effect.succeed(0),
            (first) => `${query.id}:${first}:${revision}`,
          );
        }),
        Stream.changes,
      ),
    idleTimeToLive: IDLE_TIME_TO_LIVE,
  });
  return PullRequestRefreshes.of({
    logs,
    changes: (environmentId) =>
      logs(environmentId).pipe(
        Stream.map((log) => log.latestRevision),
        Stream.changes,
      ),
    linkedThreadChanges,
  });
});

export const layer: Layer.Layer<PullRequestRefreshes, never, EnvironmentRegistry> = Layer.effect(
  PullRequestRefreshes,
  make,
);
