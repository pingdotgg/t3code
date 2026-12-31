import { assert, describe, it } from "@effect/vitest";
import {
  ProviderThreadId,
  RunAttemptId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2LaunchRefusalReason,
  OrchestrationV2ProviderFailure,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as DelegateLaunches from "./DelegateLaunches.ts";

const instanceId = ProviderInstanceId.make("claudeAgent");
const launch = (name: string, instance: string = instanceId) => ({
  threadId: ThreadId.make(`thread:${name}`),
  instanceId: ProviderInstanceId.make(instance),
  model: "opus",
  newLaunch: true,
});
const attempt = (name: string) => RunAttemptId.make(`attempt:${name}`);
const at = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

const observe = Effect.fnUntraced(function* (
  failure: Partial<OrchestrationV2ProviderFailure>,
  options: {
    readonly retryDelayMs?: number;
    readonly modelResetAt?: string;
    readonly cwd?: string;
    readonly startedSignIn?: DelegateLaunches.StartedSignIn;
  } = {},
) {
  const launches = yield* DelegateLaunches.DelegateLaunches;
  const now = yield* DateTime.now;
  yield* launches.observe(
    instanceId,
    {
      id: TurnItemId.make("item:limit"),
      providerThreadId: ProviderThreadId.make("provider-thread:limit"),
      startedAt: now,
      updatedAt: now,
      status: options.retryDelayMs === undefined ? "failed" : "running",
      failure: {
        class: "transport_error",
        code: "429",
        message: "429 Too Many Requests",
        retryable: true,
        ...failure,
      },
      ...(options.retryDelayMs === undefined
        ? {}
        : { retry: { attempt: 1, maxAttempts: null, retryDelayMs: options.retryDelayMs } }),
    },
    {
      timedRetries: new Map(),
      startedSignIn: options.startedSignIn,
      ...(options.cwd !== undefined && {
        cwd: options.cwd,
        isUsageReportCurrent: () => Effect.succeed(true),
      }),
      model: "opus",
      ...(options.modelResetAt === undefined
        ? {}
        : { modelCooldown: { model: "opus", resetAt: options.modelResetAt } }),
    },
  );
});

const refusal = <A, R>(
  effect: Effect.Effect<A, DelegateLaunches.DelegateLaunchRefusedError, R>,
): Effect.Effect<
  { readonly reason: OrchestrationV2LaunchRefusalReason; readonly retryAt?: string },
  A,
  R
> => Effect.map(Effect.flip(effect), (error) => error.refusal);

/** What the projection says of a launched thread's run. */
const setRun = Effect.fnUntraced(function* (name: string, status: string) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
    VALUES (${`run:${name}`}, ${`thread:${name}`}, 1, 'claudeAgent', ${status}, ${at(0)}, '{}')
    ON CONFLICT (run_id) DO UPDATE SET status = excluded.status
  `;
}, Effect.orDie);

/** A request that was accepted: its reservation outlives it for as long as its run is starting. */
const accept = Effect.fnUntraced(function* (name: string, instance?: string) {
  const launches = yield* DelegateLaunches.DelegateLaunches;
  yield* Effect.scoped(
    Effect.andThen(launches.reserve(launch(name, instance)), setRun(name, "preparing")),
  );
});

const names = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, index) => `${prefix}-${index}`);

describe("DelegateLaunches", () => {
  const layerWith = (
    layerInstances: Layer.Layer<ProviderInstanceRegistry.ProviderInstanceRegistry>,
  ) =>
    Layer.fresh(
      DelegateLaunches.layer.pipe(
        Layer.provide(layerInstances),
        Layer.provideMerge(SqlitePersistence.layerMemory),
      ),
    );
  const layerTest = layerWith(ProviderInstanceRegistry.layerEmpty);

  // Each block ends at 1 hour. Nothing here advances the clock before the refusal, so a launch
  // that waited for its block would hang the test.
  it.effect.each([
    {
      block: "the account's quota",
      reason: "usage_limit",
      hit: observe({ class: "usage_limit", code: null, resetAt: at(3_600_000) }),
      siblingModelBlocked: true,
    },
    {
      block: "the model's quota",
      reason: "model_usage_limit",
      hit: observe({ class: "usage_limit", code: null }, { modelResetAt: at(3_600_000) }),
      siblingModelBlocked: false,
    },
    {
      block: "the provider's retry delay",
      reason: "provider_rate_limit",
      hit: observe({}, { retryDelayMs: 3_600_000 }),
      siblingModelBlocked: true,
    },
  ] as const)(
    "refuses at once while $block is spent, and starts once it ends",
    ({ reason, hit, siblingModelBlocked }) =>
      Effect.gen(function* () {
        const launches = yield* DelegateLaunches.DelegateLaunches;
        yield* hit;
        const expected = { reason, retryAt: at(3_600_000) };
        assert.deepEqual(yield* refusal(launches.reserve(launch("new"))), expected);
        assert.deepEqual(yield* refusal(launches.acquire(attempt("new"), launch("new"))), expected);
        // Accepted work waits for its provider, but not an hour for a quota.
        const again = launches.acquire(attempt("again"), { ...launch("again"), newLaunch: false });
        if (reason !== "provider_rate_limit") assert.deepEqual(yield* refusal(again), expected);
        const sibling = yield* Effect.exit(
          launches.reserve({ ...launch("sibling"), model: "haiku" }),
        );
        assert.equal(Exit.isFailure(sibling), siblingModelBlocked);
        yield* launches.reserve(launch("other-account", "codex"));

        yield* TestClock.adjust("1 hour");
        const { valid } = yield* launches.acquire(attempt("later"), launch("later"));
        assert.isTrue(yield* valid);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([
    { block: "a provider's retry delay", hit: observe({}, { retryDelayMs: 10_000 }) },
    {
      block: "a short quota reset",
      hit: observe({ class: "usage_limit", code: null, resetAt: at(10_000) }),
    },
  ])("accepted work waits out $block and then starts", ({ hit }) =>
    Effect.gen(function* () {
      const launches = yield* DelegateLaunches.DelegateLaunches;
      yield* hit;
      const waiting: Array<boolean> = [];
      const starts = yield* Effect.forEach(
        ["a", "b"],
        (name) =>
          launches.acquire(attempt(name), {
            ...launch(name),
            newLaunch: false,
            onWaiting: (next) => Effect.sync(() => void waiting.push(next)),
          }),
        { concurrency: "unbounded" },
      ).pipe(Effect.forkScoped);
      yield* TestClock.adjust(9_999);
      assert.isUndefined(starts.pollUnsafe());
      assert.deepEqual(waiting, [true, true]);
      yield* TestClock.adjust(1);
      for (const { valid } of yield* Fiber.join(starts)) assert.isTrue(yield* valid);
      assert.deepEqual(waiting, [true, true, false, false]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("launches requested together cannot take more places than there are", () =>
    Effect.gen(function* () {
      const launches = yield* DelegateLaunches.DelegateLaunches;
      const cap = DelegateLaunches.MAX_STARTING_DELEGATES;
      const requested = names("batch", cap + 6);
      const results = yield* Effect.forEach(
        requested,
        (name) =>
          accept(name).pipe(
            Effect.as(null),
            Effect.catch((error) => Effect.succeed(error.refusal)),
          ),
        { concurrency: "unbounded" },
      );
      assert.lengthOf(
        results.filter((result) => result === null),
        cap,
      );
      // Nothing says when a boot ends, so there is no time to give.
      assert.deepEqual(
        results.filter((result) => result !== null),
        Array.from({ length: 6 }, () => ({ reason: "capacity" as const })),
      );

      // Each accepted launch starts in the place it already has.
      const accepted = requested.filter((_, index) => results[index] === null);
      for (const name of accepted) {
        const { valid } = yield* launches.acquire(attempt(name), launch(name));
        assert.isTrue(yield* valid);
      }
      const over = launches.reserve(launch("over"));
      assert.deepEqual(yield* refusal(over), { reason: "capacity" });
      // The cap is not a reason to drop work that was already accepted.
      yield* launches.acquire(attempt("resent"), { ...launch("resent"), newLaunch: false });
      yield* launches.accepted(attempt("resent"));

      yield* launches.accepted(attempt(accepted[0]!));
      yield* over;
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("a launch keeps its place for as long as its run is starting", () =>
    Effect.gen(function* () {
      const launches = yield* DelegateLaunches.DelegateLaunches;
      const cap = DelegateLaunches.MAX_STARTING_DELEGATES;
      const probe = (instance?: string) =>
        Effect.scoped(launches.reserve(launch("probe", instance)));
      // Requests that failed or were withdrawn before a run existed leave nothing behind.
      for (const name of names("withdrawn", cap + 1))
        yield* Effect.scoped(launches.reserve(launch(name)));

      const slow = names("slow", cap);
      yield* Effect.forEach(slow, (name) => accept(name), { discard: true });
      assert.deepEqual(yield* refusal(probe()), { reason: "capacity" });
      // A replay of an accepted launch has its place.
      yield* Effect.scoped(launches.reserve(launch(slow[0]!)));

      // However slow worktree setup or a boot is, it holds its account's place, and only that.
      yield* TestClock.adjust("10 minutes");
      assert.deepEqual(yield* refusal(probe()), { reason: "capacity" });
      yield* probe("codex");

      // Slow launches spread over accounts still have a bound.
      let left = DelegateLaunches.MAX_HELD_STARTS - cap;
      for (let account = 0; left > 0; account++) {
        const count = Math.min(left, cap);
        yield* Effect.forEach(names(`account-${account}`, count), (name) =>
          accept(name, `claude-${account}`),
        );
        left -= count;
        yield* TestClock.adjust("1 minute");
      }
      assert.deepEqual(yield* refusal(probe("codex")), { reason: "capacity" });

      // Cancelled during setup, which nothing reports here.
      yield* setRun(slow[0]!, "cancelled");
      yield* probe();
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("spaces a few launches after a brief rate limit and refuses the rest up front", () =>
    Effect.gen(function* () {
      const launches = yield* DelegateLaunches.DelegateLaunches;
      yield* observe({});
      const results = yield* Effect.forEach(["a", "b", "c"], (name) => Effect.exit(accept(name)), {
        concurrency: "unbounded",
      });
      assert.deepEqual(results.map(Exit.isSuccess), [true, true, false]);
      assert.deepEqual(yield* refusal(results[2]!), { reason: "capacity", retryAt: at(6_000) });

      const admitted: Array<string> = [];
      yield* Effect.forEach(
        ["a", "b"],
        (name) =>
          launches
            .acquire(attempt(name), launch(name))
            .pipe(Effect.tap(() => Effect.sync(() => admitted.push(name)))),
        { concurrency: "unbounded" },
      ).pipe(Effect.forkScoped);
      yield* TestClock.adjust(1_999);
      assert.deepEqual(admitted, []);
      yield* TestClock.adjust(1);
      assert.deepEqual(admitted, ["a"]);
      yield* TestClock.adjust(2_000);
      assert.deepEqual(admitted, ["a", "b"]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("launches held up past their openings are still spaced when they arrive together", () =>
    Effect.gen(function* () {
      const launches = yield* DelegateLaunches.DelegateLaunches;
      yield* observe({});
      yield* TestClock.adjust("2 seconds");
      const openings = yield* Effect.forEach(
        ["a", "b", "c"],
        (name) => launches.acquire(attempt(name), launch(name)),
        { concurrency: "unbounded" },
      ).pipe(Effect.forkScoped);
      yield* TestClock.adjust("4 seconds");
      const [a, b, c] = yield* Fiber.join(openings);

      // All three wait for one checkout, which frees at 16 seconds.
      yield* TestClock.adjust("10 seconds");
      assert.isTrue(yield* a!.valid);
      assert.isFalse(yield* b!.valid);
      assert.isFalse(yield* c!.valid);
      const again = yield* b!.retry.pipe(Effect.forkScoped);
      yield* TestClock.adjust(1_999);
      assert.isUndefined(again.pollUnsafe());
      // This one has already waited as long as a launch may.
      assert.deepEqual(yield* refusal(c!.retry), { reason: "capacity", retryAt: at(20_000) });
      yield* TestClock.adjust(1);
      yield* Fiber.join(again);
      assert.isTrue(yield* b!.valid);

      // The first of two openings 2 seconds apart is held up for `late`. Is the second let in?
      const secondOpens = Effect.fnUntraced(function* (
        first: string,
        second: string,
        late: number,
      ) {
        const [one, two] = yield* Effect.forEach([first, second], (name) =>
          launches.acquire(attempt(name), launch(name)).pipe(Effect.forkScoped),
        );
        yield* TestClock.adjust(2_000 + late);
        assert.isTrue(yield* (yield* Fiber.join(one!)).valid);
        yield* TestClock.adjust(2_000 - late);
        const admission = yield* Fiber.join(two!);
        return { admission, opens: yield* admission.valid };
      });
      // An ordinary start's delay does not cost the next launch its opening.
      assert.isTrue((yield* secondOpens("d", "e", 100)).opens);
      // A longer one does: the first opened only 1 ms ago.
      const { admission, opens } = yield* secondOpens("f", "g", 1_999);
      assert.isFalse(opens);
      assert.deepEqual(yield* refusal(admission.retry), {
        reason: "capacity",
        retryAt: at(28_000),
      });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("a limit that lands after admission stops the launch before its provider opens", () =>
    Effect.gen(function* () {
      const launches = yield* DelegateLaunches.DelegateLaunches;
      const admission = yield* launches.acquire(attempt("late"), launch("late"));
      yield* observe({ class: "usage_limit", code: null, resetAt: at(3_600_000) });
      assert.isFalse(yield* admission.valid);
      assert.deepEqual(yield* refusal(admission.retry), {
        reason: "usage_limit",
        retryAt: at(3_600_000),
      });
      assert.isFalse(yield* admission.valid);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  /** One Claude instance whose sign-in is whatever `auth` says at each read. */
  const layerSignIn = (
    auth: () => ServerProvider["auth"],
    usageLimitKeyForCwd?: ProviderInstance["usageLimitKeyForCwd"],
    usageLimits?: ServerProvider["usageLimits"],
  ) => {
    const driver = ProviderDriverKind.make("claudeAgent");
    let reads = 0;
    const instance = {
      instanceId,
      driverKind: driver,
      auth: { credentialBinding: { owner: "provider", key: "cli" } },
      usageLimitKeyForCwd,
      snapshot: {
        getSnapshot: Effect.sync(() => ({
          instanceId,
          driver,
          auth: auth(),
          usageLimits,
          checkedAt: at(++reads),
        })),
      },
    } as unknown as ProviderInstance;
    return layerWith(
      Layer.effect(
        ProviderInstanceRegistry.ProviderInstanceRegistry,
        Effect.map(PubSub.unbounded<void>(), (changes) =>
          ProviderInstanceRegistry.ProviderInstanceRegistry.of({
            getInstance: (id) => Effect.succeed(id === instanceId ? instance : undefined),
            listInstances: Effect.succeed([instance]),
            listUnavailable: Effect.succeed([]),
            streamChanges: Stream.fromPubSub(changes),
            subscribeChanges: PubSub.subscribe(changes),
          }),
        ),
      ),
    );
  };

  it.effect("a checkout with a credential of its own is refused only for that one's limit", () =>
    Effect.gen(function* () {
      const launches = yield* DelegateLaunches.DelegateLaunches;
      const ownKey = { ...launch("own-key"), cwd: Effect.succeed("own-key") };
      const reset = { class: "usage_limit", code: null, resetAt: at(3_600_000) } as const;
      const expected = { reason: "usage_limit", retryAt: at(3_600_000) } as const;

      yield* observe(reset);
      assert.deepEqual(yield* refusal(launches.reserve(launch("saved-login"))), expected);
      yield* Effect.scoped(launches.reserve(ownKey));
      const admission = yield* launches.acquire(attempt("own-key"), ownKey);
      assert.isTrue(yield* admission.valid);

      yield* observe(reset, { cwd: "own-key" });
      assert.isFalse(yield* admission.valid);
      assert.deepEqual(yield* refusal(launches.reserve(ownKey)), expected);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerSignIn(
          () => ({ status: "authenticated", type: "max", email: "a@example.com" }),
          (cwd) =>
            Effect.succeed(cwd === "own-key" ? { key: "own", usageLimits: undefined } : undefined),
        ),
      ),
    ),
  );

  it.effect.each([
    { window: "five_hour", reason: "usage_limit", siblingModelBlocked: true },
    { window: "seven_day_opus", reason: "model_usage_limit", siblingModelBlocked: false },
  ] as const)(
    "a usage check alone refuses a launch while $window is spent",
    ({ window, reason, siblingModelBlocked }) =>
      Effect.gen(function* () {
        const launches = yield* DelegateLaunches.DelegateLaunches;
        const start = (name: string, model = "opus") =>
          Effect.scoped(launches.reserve({ ...launch(name), model }));
        assert.deepEqual(yield* refusal(start("new")), { reason, retryAt: at(3_600_000) });
        const sibling = yield* Effect.exit(start("sibling", "haiku"));
        assert.equal(Exit.isFailure(sibling), siblingModelBlocked);
        yield* TestClock.adjust("1 hour");
        yield* start("later");
      }).pipe(
        Effect.provide(
          layerSignIn(
            () => ({ status: "authenticated", type: "max", email: "a@example.com" }),
            undefined,
            {
              checkedAt: at(0),
              windows: [
                {
                  id: window,
                  kind: "weekly",
                  label: window,
                  usedPercent: 100,
                  resetsAt: at(3_600_000),
                },
              ],
            },
          ),
        ),
      ),
  );

  it.effect("gives up on a sign-in that changes on every check, and says so", () => {
    let reads = 0;
    return Effect.gen(function* () {
      const launches = yield* DelegateLaunches.DelegateLaunches;
      const admission = yield* launches.acquire(attempt("flapping"), launch("flapping"));
      let retries = 0;
      // The start does exactly this, with the clock standing still.
      const start = Effect.gen(function* () {
        while (!(yield* admission.valid)) {
          retries++;
          yield* admission.retry;
        }
      });
      // No quota or rate limit was seen, so none is named.
      assert.deepEqual(yield* refusal(start), { reason: "account_changed" });
      assert.equal(retries, 5);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerSignIn(() =>
          ++reads % 2 === 0
            ? { status: "authenticated", type: "apiKey" }
            : { status: "authenticated", type: "max", email: "a@example.com" },
        ),
      ),
    );
  });

  it.effect("a reserved launch whose sign-in changed needs room on the new account", () => {
    const first = { status: "authenticated", type: "max", email: "a@example.com" } as const;
    const second = { status: "authenticated", type: "apiKey" } as const;
    let auth: ServerProvider["auth"] = second;
    return Effect.gen(function* () {
      const launches = yield* DelegateLaunches.DelegateLaunches;
      const slow = names("slow", DelegateLaunches.MAX_STARTING_DELEGATES);
      yield* Effect.forEach(slow, (name) => accept(name), { discard: true });
      yield* TestClock.adjust("1 minute");
      auth = first;
      yield* accept("moved");
      auth = second;
      const start = Effect.scoped(launches.acquire(attempt("moved"), launch("moved")));
      assert.deepEqual(yield* refusal(start), { reason: "capacity" });
      yield* setRun(slow[0]!, "cancelled");
      yield* start;
      // It gave up its place on the first account for the one it uses.
      assert.deepEqual(yield* refusal(Effect.scoped(launches.reserve(launch("next")))), {
        reason: "capacity",
      });
    }).pipe(Effect.provide(layerSignIn(() => auth)));
  });

  it.effect.each([
    { reported: "before", now: "only described less fully", next: {}, blocked: true },
    { reported: "before", now: "another account", next: { type: "apiKey" }, blocked: false },
    { reported: "after", now: "only described less fully", next: {}, blocked: true },
  ] as const)(
    "a limit reported $reported its sign-in is $now blocks the next launch: $blocked",
    ({ reported, next, blocked }) => {
      let auth: ServerProvider["auth"] = {
        status: "authenticated",
        type: "max",
        email: "a@example.com",
      };
      return Effect.gen(function* () {
        const launches = yield* DelegateLaunches.DelegateLaunches;
        const limit = observe(
          { class: "usage_limit", code: null, resetAt: at(3_600_000) },
          { startedSignIn: yield* launches.signIn(instanceId, "opus") },
        );
        if (reported === "before") yield* limit;
        auth = { status: "authenticated", ...next };
        if (reported === "after") yield* limit;
        const result = yield* Effect.exit(launches.reserve(launch("after")));
        assert.equal(Exit.isFailure(result), blocked);
        if (blocked)
          assert.deepEqual(yield* refusal(result), {
            reason: "usage_limit",
            retryAt: at(3_600_000),
          });
      }).pipe(Effect.scoped, Effect.provide(layerSignIn(() => auth)));
    },
  );
});
