import { type EnvironmentId, WS_METHODS } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { type EnvironmentRpcStreamFailure, subscribe } from "../rpc/client.ts";
import { followStreamInEnvironment } from "./runtime.ts";
import * as SharedSubscriptions from "./sharedSubscriptions.ts";

export type PullRequestRefreshError = EnvironmentRpcStreamFailure<
  typeof WS_METHODS.pullRequestsSubscribeRefreshes
>;

/**
 * An environment's pull request refresh counters. Each new number says reads made before it may
 * be stale; one server subscription per environment, however many reads watch it.
 */
export class PullRequestRefreshes extends Context.Service<
  PullRequestRefreshes,
  {
    /** Forge-backed reads (lists, details, checks) should read again on each value. */
    readonly changes: (
      environmentId: EnvironmentId,
    ) => Stream.Stream<number, PullRequestRefreshError>;
    /** Thread links changed; only servers with `linkedThreadRefreshes` send these. */
    readonly linkedThreadChanges: (
      environmentId: EnvironmentId,
    ) => Stream.Stream<number, PullRequestRefreshError>;
  }
>()("@t3tools/client-runtime/state/pullRequestRefreshes") {}

// Matches the atom TTL these subscriptions had before they were shared.
const IDLE_TIME_TO_LIVE = "5 minutes";

const make = Effect.gen(function* () {
  const follow =
    (
      tag:
        | typeof WS_METHODS.pullRequestsSubscribeRefreshes
        | typeof WS_METHODS.pullRequestsSubscribeLinkedThreadRefreshes,
    ) =>
    (environmentId: EnvironmentId) =>
      Stream.suspend(() => followStreamInEnvironment(environmentId, subscribe(tag, {})));
  const changes = yield* SharedSubscriptions.make({
    lookup: follow(WS_METHODS.pullRequestsSubscribeRefreshes),
    idleTimeToLive: IDLE_TIME_TO_LIVE,
  });
  const linkedThreadChanges = yield* SharedSubscriptions.make({
    lookup: follow(WS_METHODS.pullRequestsSubscribeLinkedThreadRefreshes),
    idleTimeToLive: IDLE_TIME_TO_LIVE,
  });
  return PullRequestRefreshes.of({ changes, linkedThreadChanges });
});

export const layer: Layer.Layer<PullRequestRefreshes, never, EnvironmentRegistry> = Layer.effect(
  PullRequestRefreshes,
  make,
);
