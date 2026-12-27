import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import { makeProbeBudgets, raceTransports } from "./transportRace.ts";

it.effect("starts lower priority probes immediately but prefers the loopback answer", () =>
  Effect.gen(function* () {
    const relay = yield* Deferred.make<void>();
    const started: string[] = [];
    const checks = yield* raceTransports(
      ["relay", "ssh", "tailnet", "lan", "loopback"] as const,
      (kind) => kind,
      (kind) =>
        Effect.gen(function* () {
          started.push(kind);
          if (kind === "loopback") yield* Deferred.await(relay);
          if (kind === "relay") yield* Deferred.succeed(relay, undefined);
          return kind;
        }),
    );
    assert.equal(yield* checks[0]!.result, "loopback");
    assert.equal(started.length, 5);
    assert.deepEqual(
      checks.map((check) => check.candidate),
      ["loopback", "lan", "tailnet", "ssh", "relay"],
    );
  }),
);

it("caps only timed-out URLs for one minute and clears a recovered host", () => {
  const budgets = makeProbeBudgets();
  budgets.timeout("a", 10);
  budgets.timeout("a", 20);
  assert.equal(budgets.budget("a", 60_009, 1500), 300);
  assert.equal(budgets.budget("b", 30, 1500), 1500);
  assert.equal(budgets.budget("a", 60_010, 1500), 1500);
  budgets.timeout("a", 61_000);
  budgets.answered("a");
  assert.equal(budgets.budget("a", 61_001, 1500), 1500);
});
