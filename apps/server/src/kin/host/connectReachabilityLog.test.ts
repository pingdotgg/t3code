import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { makeConnectReachabilityLog } from "./connectReachabilityLog.ts";

const checkedAt = "2026-12-03T00:00:00.000Z";
const reachable = {
  status: "reachable",
  checkedAt,
  readyConnections: 4,
  protocol: null,
} as const;
const noConnector = {
  status: "unreachable",
  checkedAt,
  cause: "no_connector",
  reason: "Fixture: the edge has no connection.",
  hint: null,
  fix: "Check the logs.",
} as const;

it.effect(
  "ignores a startup miss without logging a false recovery, but reports one after startup",
  () =>
    Effect.gen(function* () {
      const changed = yield* makeConnectReachabilityLog;
      yield* TestClock.adjust("43 seconds");
      assert.isTrue(yield* changed(reachable));
      yield* TestClock.adjust("27 seconds");
      assert.isFalse(yield* changed(noConnector));
      yield* TestClock.adjust("2 minutes");
      assert.isFalse(yield* changed(reachable));
      assert.isTrue(yield* changed(noConnector));
      assert.isFalse(yield* changed(noConnector));
      assert.isTrue(yield* changed(reachable));
    }),
);

it.effect(
  "reports a persistent connector outage when startup ends, and never masks a different cause",
  () =>
    Effect.gen(function* () {
      const changed = yield* makeConnectReachabilityLog;
      assert.isFalse(yield* changed(noConnector));
      assert.isTrue(yield* changed({ ...noConnector, cause: "origin_unreachable" }));
      assert.isFalse(yield* changed(noConnector));
      yield* TestClock.adjust("2 minutes");
      assert.isTrue(yield* changed(noConnector));
      assert.isFalse(yield* changed(noConnector));
    }),
);
