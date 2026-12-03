import type { EnvironmentConnectReachability } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

import { MINUTE_MS } from "../durations.ts";

const STARTUP_GRACE_MS = 2 * MINUTE_MS;

export const makeConnectReachabilityLog = Effect.gen(function* () {
  const startedAt = yield* Clock.currentTimeMillis;
  const lastReported = yield* Ref.make<EnvironmentConnectReachability | undefined>(undefined);
  return Effect.fn("KinHost.changedConnectReachabilityLog")(function* (
    result: EnvironmentConnectReachability,
  ) {
    const now = yield* Clock.currentTimeMillis;
    // Leave the previous log state intact so a persistent miss can still be reported.
    if (
      result.status === "unreachable" &&
      result.cause === "no_connector" &&
      now - startedAt < STARTUP_GRACE_MS
    )
      return false;
    return yield* Ref.modify(lastReported, (last) => [
      last?.status !== result.status ||
        (last.status === "unreachable" &&
          result.status === "unreachable" &&
          last.cause !== result.cause),
      result,
    ]);
  });
});
