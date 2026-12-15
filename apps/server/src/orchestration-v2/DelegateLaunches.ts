import type {
  OrchestrationV2TurnItem,
  ProviderInstanceId,
  RunAttemptId,
  ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { exhaustedUsageWindow, planUsageWindows } from "@t3tools/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import type * as Scope from "effect/Scope";
import { windowLimitsModel } from "../provider/claudeUsageLimits.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import type { EffectOutboxError } from "./EffectOutbox.ts";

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

const pressureCodes = new Set([
  "serverOverloaded",
  "429",
  "api_error_529",
  "overloaded",
  "rate_limit",
]);

type LimitSignal = FailureItem | { readonly resetAt: string; readonly updatedAt: DateTime.Utc };

function retryAt(item: LimitSignal, rateLimited: boolean) {
  if ("resetAt" in item) {
    const at = DateTime.toEpochMillis(item.updatedAt);
    return { at, reset: Date.parse(item.resetAt), until: at };
  }
  if (item.status !== "failed" && !(item.status === "running" && item.retry)) return;
  const { failure } = item;
  if (
    !rateLimited &&
    failure.class !== "usage_limit" &&
    !pressureCodes.has(failure.code ?? "") &&
    !/\b(?:HTTP(?: status)?[: ]+429|429 Too Many Requests|rate limit exceeded)\b/i.test(
      failure.message,
    )
  )
    return;
  const at = DateTime.toEpochMillis(item.updatedAt);
  const reset = failure.resetAt == null ? 0 : Date.parse(failure.resetAt);
  return {
    at,
    reset,
    until: at + (item.retry?.retryDelayMs ?? (reset > at ? 0 : BACKOFF_MS)),
  };
}

function transition(
  state: Pressure,
  now: number,
  event:
    | { type: "limited"; until: number; recent: number }
    | { type: "quota-opened" }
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
  if (event.type === "quota-opened")
    return { ...state, blockedUntil: Math.max(now, state.blockedUntil) };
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
  readonly setResendWaiting?: (waiting: boolean) => Effect.Effect<void, EffectOutboxError>;
}

interface Job {
  readonly attemptId: RunAttemptId;
  readonly slot: LaunchSlot;
  readonly ready: Deferred.Deferred<void>;
}
interface QuotaHold {
  readonly instanceId: ProviderInstanceId;
  readonly auth: ServerProvider["auth"] | undefined;
  readonly at: number;
  readonly reset: number;
}

function reconcileQuota(
  hold: QuotaHold,
  provider: ServerProvider,
  now: number,
): QuotaHold | undefined {
  const { auth, usageLimits } = provider;
  if (
    auth.status === "authenticated" &&
    hold.auth &&
    ((auth.type && hold.auth.type && auth.type !== hold.auth.type) ||
      auth.endpoint !== hold.auth.endpoint ||
      (auth.email && hold.auth.email && auth.email !== hold.auth.email) ||
      (auth.profileId && hold.auth.profileId && auth.profileId !== hold.auth.profileId) ||
      (auth.workspaceId && hold.auth.workspaceId && auth.workspaceId !== hold.auth.workspaceId))
  )
    return;
  if (
    !usageLimits ||
    Date.parse(usageLimits.checkedAt) <= hold.at ||
    usageLimits.zeroSpendCap ||
    !usageLimits.windows.length
  )
    return hold;
  // A failed probe can still have newer, incremental window updates. They can
  // establish exhaustion but cannot prove that every allowance has recovered.
  let reset = hold.reset;
  let exhausted = false;
  // Cursor Auto can use either pool. Only exhaustion of both blocks every model.
  const windows =
    provider.driver === "cursor"
      ? [exhaustedUsageWindow(provider, now, "auto")]
      : planUsageWindows(provider.driver, usageLimits.windows);
  for (const window of windows) {
    if (
      !window ||
      window.usedPercent < 100 ||
      window.modelIds ||
      window.providerIds ||
      (provider.driver === "opencode" && window.id.startsWith("go_")) ||
      (provider.driver === "antigravity" && /^(gemini|3p)-/.test(window.id)) ||
      !windowLimitsModel(window, null)
    )
      continue;
    const end = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
    if (end <= now) continue;
    exhausted = true;
    if (end > reset) reset = end;
  }
  if (!exhausted && !usageLimits.unavailable) return;
  return reset === hold.reset ? hold : { ...hold, auth, reset };
}

interface Account {
  quota?: QuotaHold;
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
    ) => Effect.Effect<void, EffectOutboxError, Scope.Scope>;
    readonly accepted: (attemptId: RunAttemptId) => Effect.Effect<void>;
    readonly observe: (
      instanceId: ProviderInstanceId,
      item: LimitSignal,
      rateLimited?: boolean,
    ) => Effect.Effect<void>;
    readonly finish: (attemptId: RunAttemptId, succeeded: boolean) => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/DelegateLaunches") {}

const make = Effect.gen(function* () {
  const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const providers = Option.getOrUndefined(
    yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry),
  );
  const accounts = new Map<string, Account>();
  const knownAccounts = new WeakMap<ProviderInstance, string>();
  const starting = new Map<Job, { account: Account; expires: number }>();
  const wake = yield* Queue.sliding<void>(1);
  const signal = Queue.offer(wake, undefined).pipe(Effect.asVoid);
  const accountKey = Effect.fn("DelegateLaunches.accountKey")(function* (id: ProviderInstanceId) {
    const instance = yield* instances.getInstance(id);
    const binding = instance?.auth?.credentialBinding;
    const individual = `instance:\0${id}`;
    if (!instance || !binding) return individual;
    const shared = `binding:\0${instance.driverKind}\0${binding.owner}\0${binding.key}`;
    if (binding.owner === "t3") return shared;
    const { auth } = yield* instance.snapshot.getSnapshot;
    // A failed probe omits the auth type. Keep the last known override for
    // this instance so a missing API key classification cannot bypass a retry.
    if (auth.status === "unknown" && !auth.type && !auth.endpoint)
      return knownAccounts.get(instance) ?? shared;
    const key =
      !auth.endpoint &&
      auth.type !== "apiKey" &&
      auth.type !== "customEndpoint" &&
      auth.type !== "bedrock" &&
      auth.type !== "vertex" &&
      (auth.status === "unknown" || auth.email || auth.workspaceId || auth.profileId)
        ? shared
        : individual;
    knownAccounts.set(instance, key);
    return key;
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

  // A credit redemption or new sign-in can release a quota hold early. The
  // provider's retry delay remains independent of its quota window.
  if (providers)
    yield* providers.streamChanges.pipe(
      Stream.runForEach((snapshots) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          for (const account of accounts.values()) {
            const hold = account.quota;
            if (!hold) continue;
            const provider = snapshots.find((snapshot) => snapshot.instanceId === hold.instanceId);
            if (!provider) continue;
            const quota = reconcileQuota(hold, provider, now);
            if (quota === hold) continue;
            if (quota) account.quota = quota;
            else {
              delete account.quota;
              account.pressure = transition(account.pressure, now, { type: "quota-opened" });
            }
            yield* signal;
          }
        }),
      ),
      Effect.forkScoped,
    );

  // There is one wakeup for the earliest eligible launch. Rotate both accounts
  // and parents after each grant, leaving FIFO order within a parent's batch.
  const dispatch = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    let deadline = Infinity;
    // Match the outbox worker's escape for unanswered provider requests.
    for (const [job, { account, expires }] of starting) {
      if (expires <= now) {
        starting.delete(job);
        account.launches.delete(job.attemptId);
      } else deadline = Math.min(deadline, expires);
    }
    for (const [key, account] of accounts) {
      const { launches, pending } = account;
      for (const [id, { expires, launchedAt }] of launches) {
        if (expires <= now) {
          launches.delete(id);
          account.pressure = transition(account.pressure, now, { type: "success", launchedAt });
        } else deadline = Math.min(deadline, expires);
      }
      if (account.quota?.reset) {
        if (account.quota.reset > now) {
          deadline = Math.min(deadline, account.quota.reset);
          continue;
        }
        delete account.quota;
        account.pressure = transition(account.pressure, now, { type: "quota-opened" });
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
      starting.set(job, { account, expires });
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
        (account) =>
          Effect.gen(function* () {
            const jobs = account.pending.get(parent);
            if (jobs?.delete(job) && !jobs.size) account.pending.delete(parent);
            if (starting.delete(job)) account.launches.delete(attemptId);
            yield* signal;
          }),
      );
      if (slot.setResendWaiting) yield* slot.setResendWaiting(true);
      yield* slot.release;
      yield* signal;
      yield* Deferred.await(ready);
      if (slot.setResendWaiting) yield* slot.setResendWaiting(false);
    }),
    accepted: Effect.fn("DelegateLaunches.accepted")(function* (attemptId) {
      for (const job of starting.keys()) {
        if (job.attemptId !== attemptId) continue;
        starting.delete(job);
        yield* signal;
        return;
      }
    }),
    observe: Effect.fn("DelegateLaunches.observe")(function* (
      instanceId,
      item,
      rateLimited = false,
    ) {
      const timing = retryAt(item, rateLimited);
      if (!timing) return;
      const { at, reset, until } = timing;
      const key = yield* accountKey(instanceId);
      const now = yield* Clock.currentTimeMillis;
      const checkQuota = reset > now || ("failure" in item && item.failure.class === "usage_limit");
      const provider =
        checkQuota && providers
          ? (yield* providers.getProviders).find((snapshot) => snapshot.instanceId === instanceId)
          : undefined;
      // Persisted failures identify an instance, not its current login. After a
      // restart only the current account's own exhausted windows can set a deadline.
      const restoring = "resetAt" in item;
      const awaitingProbe = restoring && !provider?.usageLimits;
      const hold = {
        instanceId,
        auth: awaitingProbe ? undefined : provider?.auth,
        at,
        reset: restoring ? 0 : reset,
      };
      const quota = checkQuota && provider ? reconcileQuota(hold, provider, now) : hold;
      if (restoring && !awaitingProbe && !quota?.reset) return;
      const account = accountFor(key);
      if (checkQuota && quota && (!account.quota || quota.reset > account.quota.reset))
        account.quota = quota;
      account.pressure = transition(account.pressure, now, {
        type: "limited",
        until: awaitingProbe ? now + BACKOFF_MS : until,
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
