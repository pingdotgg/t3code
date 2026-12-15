import type {
  OrchestrationV2TurnItem,
  ProviderInstanceId,
  RunAttemptId,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";

// A provider accepts a turn before it sends the first retry. Count recent launches
// beyond that receipt, but never hold a permit for the lifetime of a waiting parent.
const OBSERVATION_MS = 30_000;
const MAX_RECOVERY_WINDOW = 24;
const BACKOFF_MS = 2_000;

type Pressure =
  | { readonly phase: "healthy" }
  | {
      readonly phase: "recovering";
      readonly limit: number;
      readonly nextAt: number;
      readonly blockedUntil: number;
      readonly reducedAt: number;
    };

type FailureItem = Pick<
  Extract<OrchestrationV2TurnItem, { type: "error" }>,
  "status" | "retry" | "failure" | "updatedAt"
>;

function retryAt(item: FailureItem) {
  if (item.status !== "failed" && !(item.status === "running" && item.retry)) return;
  const { failure } = item;
  if (
    failure.class !== "usage_limit" &&
    failure.code !== "serverOverloaded" &&
    failure.code !== "429" &&
    !/\b(?:HTTP(?: status)?[: ]+429|429 Too Many Requests|rate limit exceeded)\b/i.test(
      failure.message,
    )
  )
    return;
  const at = DateTime.toEpochMillis(item.updatedAt);
  const reset = failure.resetAt == null ? 0 : Date.parse(failure.resetAt);
  return Math.max(
    Number.isFinite(reset) ? reset : 0,
    at + (item.retry?.retryDelayMs ?? (reset > at ? 0 : BACKOFF_MS)),
  );
}

function transition(
  state: Pressure,
  now: number,
  event:
    | { type: "limited"; until: number; recent: number }
    | { type: "launch" }
    | { type: "success"; launchedAt: number },
): Pressure {
  if (event.type === "limited") {
    const limit = state.phase === "healthy" ? MAX_RECOVERY_WINDOW : state.limit;
    const blockedUntil = state.phase === "healthy" ? 0 : state.blockedUntil;
    const until = Math.max(blockedUntil, event.until);
    const reduce = state.phase === "healthy" || now - state.reducedAt >= OBSERVATION_MS;
    return {
      phase: "recovering",
      // Discount the refused start and reserve a foreground request. Concurrent
      // reports in the same observation window only extend the deadline.
      limit: reduce ? Math.max(1, Math.min(limit - 1, event.recent - 2)) : limit,
      reducedAt: reduce ? now : state.reducedAt,
      blockedUntil: until,
      nextAt: Math.max(until, state.phase === "healthy" ? 0 : state.nextAt),
    };
  }
  if (state.phase === "healthy") return state;
  if (event.type === "launch")
    return { ...state, nextAt: now + Math.ceil(BACKOFF_MS / state.limit) };
  if (event.launchedAt < state.blockedUntil) return state;
  return state.limit >= MAX_RECOVERY_WINDOW - 1
    ? { phase: "healthy" }
    : { ...state, limit: state.limit + 1 };
}

export interface LaunchSlot {
  readonly release: Effect.Effect<unknown>;
  readonly capacity: number;
}

interface Job {
  readonly attemptId: RunAttemptId;
  readonly slot: LaunchSlot;
  readonly ready: Deferred.Deferred<void>;
}
interface Account {
  pressure: Pressure;
  readonly pending: Map<ThreadId, Set<Job>>;
  readonly launches: Map<RunAttemptId, { launchedAt: number; expires: number }>;
}

export class DelegateLaunches extends Context.Service<
  DelegateLaunches,
  {
    readonly acquire: (
      instanceId: ProviderInstanceId,
      parent: ThreadId,
      attemptId: RunAttemptId,
      slot: LaunchSlot,
    ) => Effect.Effect<void, never, Scope.Scope>;
    readonly observe: (instanceId: ProviderInstanceId, item: FailureItem) => Effect.Effect<void>;
    readonly finish: (attemptId: RunAttemptId, succeeded: boolean) => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/DelegateLaunches") {}

const make = Effect.gen(function* () {
  const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const accounts = new Map<string, Account>();
  const starting = new Map<Job, number>();
  const wake = yield* Queue.sliding<void>(1);
  const signal = Queue.offer(wake, undefined).pipe(Effect.asVoid);
  const accountKey = Effect.fn("DelegateLaunches.accountKey")(function* (id: ProviderInstanceId) {
    const instance = yield* instances.getInstance(id);
    const binding = instance?.auth?.credentialBinding;
    return binding && instance
      ? `binding:\0${instance.driverKind}\0${binding.owner}\0${binding.key}`
      : `instance:\0${id}`;
  });
  const accountFor = (key: string) => {
    const existing = accounts.get(key);
    if (existing) return existing;
    const account: Account = {
      pressure: { phase: "healthy" },
      pending: new Map(),
      launches: new Map(),
    };
    accounts.set(key, account);
    return account;
  };

  // There is one wakeup for the earliest eligible launch. Rotate both accounts
  // and parents after each grant, leaving FIFO order within a parent's batch.
  const dispatch = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    let deadline = Infinity;
    // Match the outbox worker's escape for unanswered provider requests.
    for (const [job, expires] of starting) {
      if (expires <= now) starting.delete(job);
      else deadline = Math.min(deadline, expires);
    }
    for (const [key, account] of accounts) {
      const { launches, pending } = account;
      for (const [id, { expires, launchedAt }] of launches) {
        if (expires <= now) {
          launches.delete(id);
          account.pressure = transition(account.pressure, now, { type: "success", launchedAt });
        } else deadline = Math.min(deadline, expires);
      }
      const pressure = account.pressure;
      const first = pending.entries().next().value;
      if (!first) {
        if (!launches.size) {
          const idleAt = pressure.phase === "healthy" ? now : pressure.blockedUntil + 5 * 60_000;
          if (idleAt <= now) accounts.delete(key);
          else deadline = Math.min(deadline, idleAt);
        }
        continue;
      }
      const [parent, jobs] = first;
      const job = jobs.values().next().value!;
      if (starting.size >= job.slot.capacity) continue;
      if (pressure.phase === "recovering" && launches.size >= pressure.limit) continue;
      if (pressure.phase === "recovering" && pressure.nextAt > now) {
        deadline = Math.min(deadline, pressure.nextAt);
        continue;
      }
      jobs.delete(job);
      pending.delete(parent);
      if (jobs.size) pending.set(parent, jobs);
      accounts.delete(key);
      accounts.set(key, account);
      const expires = now + OBSERVATION_MS;
      starting.set(job, expires);
      launches.set(job.attemptId, { launchedAt: now, expires });
      deadline = Math.min(deadline, expires);
      account.pressure = transition(pressure, now, { type: "launch" });
      yield* Deferred.succeed(job.ready, undefined);
    }
    if (deadline === Infinity) yield* Queue.take(wake);
    else
      yield* Queue.take(wake).pipe(
        Effect.timeoutOption(Math.min(86_400_000, Math.max(1, deadline - now))),
      );
  });
  yield* dispatch.pipe(Effect.forever, Effect.forkScoped);

  return DelegateLaunches.of({
    acquire: Effect.fn("DelegateLaunches.acquire")(function* (instanceId, parent, attemptId, slot) {
      const ready = yield* Deferred.make<void>();
      const job = { attemptId, slot, ready };
      const key = yield* accountKey(instanceId);
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const account = accountFor(key);
          const jobs = account.pending.get(parent) ?? new Set<Job>();
          jobs.add(job);
          account.pending.set(parent, jobs);
          return account;
        }),
        (account, exit) =>
          Effect.gen(function* () {
            const jobs = account.pending.get(parent);
            if (jobs?.delete(job) && !jobs.size) account.pending.delete(parent);
            if (starting.delete(job) && Exit.isFailure(exit)) account.launches.delete(attemptId);
            yield* signal;
          }),
      );
      yield* slot.release;
      yield* signal;
      yield* Deferred.await(ready);
    }),
    observe: Effect.fn("DelegateLaunches.observe")(function* (instanceId, item) {
      const until = retryAt(item);
      if (until === undefined) return;
      const key = yield* accountKey(instanceId);
      const now = yield* Clock.currentTimeMillis;
      const account = accountFor(key);
      account.pressure = transition(account.pressure, now, {
        type: "limited",
        until,
        recent: account.launches.size,
      });
      yield* signal;
    }),
    finish: Effect.fn("DelegateLaunches.finish")(function* (attemptId, succeeded) {
      for (const account of accounts.values()) {
        const launch = account.launches.get(attemptId);
        if (!launch) continue;
        account.launches.delete(attemptId);
        if (succeeded)
          account.pressure = transition(account.pressure, yield* Clock.currentTimeMillis, {
            type: "success",
            launchedAt: launch.launchedAt,
          });
        yield* signal;
        return;
      }
    }),
  });
});

export const layer = Layer.effect(DelegateLaunches, make);
