import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { AnalyticsService } from "../src/telemetry/AnalyticsService.ts";

/** Record events in tests without reading an install ID or starting a delivery loop. */
export const makeTestAnalytics = (
  record: AnalyticsService["Service"]["record"] = () => Effect.succeed(false),
) =>
  AnalyticsService.of({
    status: Effect.succeed({ effectiveTier: "minimal", configuredTier: "minimal" }),
    statusChanges: Stream.empty,
    setTier: () => Effect.die("Unexpected telemetry change"),
    record,
    recordMilestone: () => Effect.void,
    recordError: () => Effect.succeed(false),
    flush: Effect.void,
    sendNow: () => Effect.succeed(false),
    enabled: false,
    preference: Effect.succeed({ enabled: false, lockedBy: null }),
    setUserEnabled: () => Effect.succeed({ enabled: false, lockedBy: null }),
    sessionId: "test-session",
    internalDevice: Effect.succeed(false),
    setInternalDevice: () => Effect.succeed(false),
    recordOwners: () => Effect.void,
    watchOwners: () => Effect.void,
  });

export const layerTestAnalytics = Layer.succeed(AnalyticsService, makeTestAnalytics());
