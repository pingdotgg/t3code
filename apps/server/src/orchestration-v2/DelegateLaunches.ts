import type {
  OrchestrationV2TurnItem,
  ProviderInstanceId,
  RunAttemptId,
  ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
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
    // Terminal items retain the last retry for display. Its timer began
    // with the running notification and must not restart at failure.
    until:
      at +
      ((item.status === "running" ? item.retry?.retryDelayMs : null) ??
        (reset > at ? 0 : BACKOFF_MS)),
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
  readonly instanceId: ProviderInstanceId;
  readonly model: string | undefined;
  account: Account;
  readonly attemptId: RunAttemptId;
  readonly slot: LaunchSlot;
  readonly ready: Deferred.Deferred<void>;
}
interface QuotaHold {
  readonly model?: string | { readonly id: string };
  readonly probeUntil?: number;
  readonly candidateUntil?: number;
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
    (Date.parse(provider.checkedAt) > hold.at ||
      Date.parse(usageLimits?.checkedAt ?? "") > hold.at) &&
    hold.auth &&
    ((auth.type && hold.auth.type && auth.type !== hold.auth.type) ||
      auth.endpoint !== hold.auth.endpoint ||
      (auth.email && hold.auth.email && auth.email !== hold.auth.email) ||
      (auth.profileId && hold.auth.profileId && auth.profileId !== hold.auth.profileId) ||
      (auth.workspaceId && hold.auth.workspaceId && auth.workspaceId !== hold.auth.workspaceId))
  )
    return;
  if (!usageLimits || Date.parse(usageLimits.checkedAt) <= hold.at || !usageLimits.windows.length)
    return hold;
  // A failed probe can still have newer, incremental window updates. They can
  // establish exhaustion but cannot prove that every allowance has recovered.
  const { model } = hold;
  const exhausted =
    model === undefined
      ? exhaustedUsageWindow(provider, now, null)
      : usageLimits.windows.find((window) =>
          typeof model === "string"
            ? !windowLimitsModel(window, null) && windowLimitsModel(window, model)
            : window.id === model.id,
        );
  if (model !== undefined) {
    // A gateway cooldown has no subscription window. Only a matching
    // allowance or a new login can release it before its own deadline.
    if (!exhausted) return hold;
    if (exhausted.usedPercent < 100 || Date.parse(exhausted.resetsAt ?? "") <= now)
      return usageLimits.unavailable ? hold : undefined;
  }
  if (!exhausted) return usageLimits.unavailable ? hold : undefined;
  const reset = Date.parse(exhausted.resetsAt ?? "");
  if (!Number.isFinite(reset) || (usageLimits.unavailable && reset <= hold.reset)) return hold;
  return {
    at: Date.parse(usageLimits.checkedAt),
    auth,
    reset,
    ...(model !== undefined && { model }),
  };
}

interface Account {
  quota?: QuotaHold;
  pressure: Pressure;
  readonly modelResets: Map<string, QuotaHold>;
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
      model?: string,
    ) => Effect.Effect<void, EffectOutboxError, Scope.Scope>;
    readonly accepted: (attemptId: RunAttemptId) => Effect.Effect<void>;
    readonly observe: (
      instanceId: ProviderInstanceId,
      item: LimitSignal,
      rateLimited?: boolean,
      modelCooldown?: {
        model: string;
        resetAt: string;
        accountResetAt?: string | null | undefined;
      },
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
  const starting = new Map<Job, number>();
  const wake = yield* Queue.sliding<void>(1);
  const signal = Queue.offer(wake, undefined).pipe(Effect.asVoid);
  const accountKey = Effect.fn("DelegateLaunches.accountKey")(function* (id: ProviderInstanceId) {
    const instance = yield* instances.getInstance(id);
    const binding = instance?.auth?.credentialBinding;
    const individual = `instance:\0${id}`;
    if (!instance || !binding) return individual;
    const shared = `binding:\0${instance.driverKind}\0${binding.owner}\0${binding.key}`;
    if (binding.owner === "t3") return shared;
    let { auth } = yield* instance.snapshot.getSnapshot;
    // A failed probe omits the auth type. Keep the last known override for
    // this instance so a missing API key classification cannot bypass a retry.
    if (auth.status === "unknown" && !auth.type && !auth.endpoint) {
      const known = knownAccounts.get(instance);
      if (known) return known;
      // Startup recovery precedes the first CLI probe. The registry can
      // already have the cached auth classification for this instance.
      if (providers)
        auth = (yield* providers.getProviders).find((p) => p.instanceId === id)?.auth ?? auth;
    }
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
      modelResets: new Map(),
      pending: new Map(),
      launches: new Map(),
    };
    accounts.set(key, account);
    return account;
  };

  const reconcileModels = (
    account: Account,
    provider: ServerProvider,
    now: number,
    since: number,
  ) => {
    const { modelResets } = account;
    for (const [key, hold] of modelResets) {
      const next = reconcileQuota(hold, provider, now);
      if (next) modelResets.set(key, next);
      else modelResets.delete(key);
    }
    // Startup has the failed instance and deadline but no reliable model.
    // Recover the actual scope from the current login's named allowances.
    const { usageLimits } = provider;
    if (!usageLimits || Date.parse(usageLimits.checkedAt) <= since) return;
    for (const window of usageLimits.windows) {
      if (windowLimitsModel(window, null) || window.usedPercent < 100) continue;
      const reset = Date.parse(window.resetsAt ?? "");
      if (!(reset > now) || modelResets.has(window.id)) continue;
      modelResets.set(window.id, {
        model: { id: window.id },
        auth: provider.auth,
        at: Date.parse(usageLimits.checkedAt),
        reset,
      });
    }
  };

  // A credit redemption or new sign-in can release a quota hold early. The
  // provider's retry delay remains independent of its quota window.
  if (providers)
    yield* providers.streamChanges.pipe(
      Stream.runForEach((snapshots) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          if (
            ![...accounts.values()].some(
              (account) => account.quota || account.modelResets.size || account.pending.size,
            )
          )
            return;
          const keys = new Map<ProviderInstanceId, string>();
          for (const snapshot of snapshots)
            keys.set(snapshot.instanceId, yield* accountKey(snapshot.instanceId));
          for (const [key, account] of accounts) {
            for (const [parent, jobs] of account.pending) {
              for (const job of jobs) {
                const next = keys.get(job.instanceId);
                if (!next || next === key) continue;
                jobs.delete(job);
                job.account = accountFor(next);
                const queue = job.account.pending.get(parent) ?? new Set<Job>();
                queue.add(job);
                job.account.pending.set(parent, queue);
              }
              if (!jobs.size) account.pending.delete(parent);
            }
          }
          // A shared login can appear several times in a registry update. Its
          // newest allowance must win even if an older alias reports capacity.
          for (const provider of snapshots.toSorted(
            (a, b) =>
              Date.parse(b.usageLimits?.checkedAt ?? b.checkedAt) -
              Date.parse(a.usageLimits?.checkedAt ?? a.checkedAt),
          )) {
            const account = accounts.get(keys.get(provider.instanceId)!);
            if (!account) continue;
            const hold = account.quota;
            reconcileModels(account, provider, now, hold?.at ?? Infinity);
            if (!hold) continue;
            const quota = reconcileQuota(hold, provider, now);
            if (quota === hold) continue;
            if (quota) {
              account.quota = quota;
              if (quota.reset && account.pressure.phase === "healthy")
                account.pressure = transition(account.pressure, now, {
                  type: "limited",
                  until: now,
                  recent: account.launches.size,
                });
            } else {
              delete account.quota;
              account.pressure = transition(account.pressure, now, { type: "quota-opened" });
            }
          }
          yield* signal;
        }),
      ),
      Effect.forkScoped,
    );

  // There is one wakeup for the earliest eligible launch. Rotate both accounts
  // and parents after each grant, leaving FIFO order within a parent's batch.
  const dispatch = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    let deadline = Infinity;
    // A slow boot stops occupying a shared worker slot after the outbox
    // escape time, but still counts against its own account until acceptance.
    let occupied = 0;
    const slow = new Map<Account, number>();
    for (const [job, until] of starting) {
      if (until <= now) slow.set(job.account, (slow.get(job.account) ?? 0) + 1);
      else {
        occupied++;
        deadline = Math.min(deadline, until);
      }
    }
    for (const [key, account] of accounts) {
      const { launches, pending } = account;
      for (const [id, { expires, launchedAt }] of launches) {
        if (expires <= now) {
          launches.delete(id);
          account.pressure = transition(account.pressure, now, { type: "success", launchedAt });
        } else deadline = Math.min(deadline, expires);
      }
      for (const [model, { reset }] of account.modelResets) {
        if (reset > now) deadline = Math.min(deadline, reset);
        else {
          account.modelResets.delete(model);
          account.pressure = transition(account.pressure, now, {
            type: "limited",
            until: now,
            recent: launches.size,
          });
        }
      }
      if (account.quota?.probeUntil && account.quota.probeUntil > now) {
        deadline = Math.min(deadline, account.quota.probeUntil);
        continue;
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
      if (!pending.size) {
        if (!launches.size && !account.modelResets.size) {
          const idleAt = pressure.phase === "healthy" ? now : pressure.blockedUntil + 5 * 60_000;
          if (idleAt > now) deadline = Math.min(deadline, idleAt);
          else if (account.quota?.candidateUntil && account.quota.candidateUntil > now) {
            account.pressure = { phase: "healthy" };
            deadline = Math.min(deadline, account.quota.candidateUntil);
          } else accounts.delete(key);
        }
        continue;
      }
      let selected: { parent: ThreadId; jobs: Set<Job>; job: Job } | undefined;
      for (const [parent, jobs] of pending) {
        for (const job of jobs) {
          const model = job.model;
          if (
            model &&
            account.modelResets.size &&
            (account.modelResets.has(model) ||
              [...account.modelResets.values()].some(
                (hold) => typeof hold.model === "object" && windowLimitsModel(hold.model, model),
              ))
          )
            continue;
          selected = { parent, jobs, job };
          break;
        }
        if (selected) break;
      }
      if (!selected || occupied + (slow.get(account) ?? 0) >= selected.job.slot.capacity) continue;
      const { parent, jobs, job } = selected;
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
      occupied++;
      starting.set(job, expires);
      launches.set(job.attemptId, { launchedAt: now, expires: Infinity });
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
    acquire: Effect.fn("DelegateLaunches.acquire")(
      function* (instanceId, parent, attemptId, slot, model) {
        const ready = yield* Deferred.make<void>();
        const key = yield* accountKey(instanceId);
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const account = accountFor(key);
            const job = { instanceId, model, account, attemptId, slot, ready };
            const jobs = account.pending.get(parent) ?? new Set<Job>();
            jobs.add(job);
            account.pending.set(parent, jobs);
            return job;
          }),
          (job) =>
            Effect.gen(function* () {
              const { account } = job;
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
      },
    ),
    accepted: Effect.fn("DelegateLaunches.accepted")(function* (attemptId) {
      for (const job of starting.keys()) {
        if (job.attemptId !== attemptId) continue;
        const now = yield* Clock.currentTimeMillis;
        starting.delete(job);
        const launch = job.account.launches.get(attemptId);
        if (launch) launch.expires = now + OBSERVATION_MS;
        yield* signal;
        return;
      }
    }),
    observe: Effect.fn("DelegateLaunches.observe")(function* (
      instanceId,
      item,
      rateLimited = false,
      modelCooldown,
    ) {
      const timing = retryAt(item, rateLimited);
      if (!timing) return;
      const { at, until } = timing;
      const reset = modelCooldown
        ? Date.parse(modelCooldown.accountResetAt ?? "") || 0
        : timing.reset;
      const key = yield* accountKey(instanceId);
      const now = yield* Clock.currentTimeMillis;
      const checkQuota =
        reset > now ||
        modelCooldown?.accountResetAt === null ||
        (!modelCooldown && "failure" in item && item.failure.class === "usage_limit");
      const snapshots =
        (checkQuota || modelCooldown) && providers ? yield* providers.getProviders : [];
      const provider = snapshots.find((snapshot) => snapshot.instanceId === instanceId);
      // Persisted failures identify an instance, not its current login. After a
      // restart only the current account's own exhausted windows can set a deadline.
      const restoring = "resetAt" in item;
      const awaitingProbe =
        restoring &&
        (yield* (
          (yield* instances.getInstance(instanceId))?.snapshot.isAwaitingFirstCheck ??
          Effect.succeed(false)
        ));
      const hold: QuotaHold = {
        ...(restoring && { candidateUntil: reset }),
        ...(awaitingProbe && { probeUntil: Math.min(reset, now + OBSERVATION_MS) }),
        auth: restoring ? undefined : provider?.auth,
        at,
        reset: restoring ? 0 : reset,
      };
      let latest = provider;
      for (const snapshot of snapshots) {
        if (snapshot === provider || !snapshot.usageLimits || snapshot.driver !== provider?.driver)
          continue;
        if (latest?.usageLimits && latest.usageLimits.checkedAt >= snapshot.usageLimits.checkedAt)
          continue;
        if ((yield* accountKey(snapshot.instanceId)) === key) latest = snapshot;
      }
      const account = accountFor(key);
      if (modelCooldown) {
        const { model, resetAt } = modelCooldown;
        const end = Date.parse(resetAt);
        if (end > Math.max(now, account.modelResets.get(model)?.reset ?? 0))
          account.modelResets.set(model, { model, reset: end, at, auth: provider?.auth });
      }
      if (latest) reconcileModels(account, latest, now, at);
      if (modelCooldown && !checkQuota) return yield* signal;
      const quota = latest ? reconcileQuota(hold, latest, now) : hold;
      if (restoring && !quota) return yield* signal;
      if (checkQuota && quota) {
        const previous = account.quota;
        if (!previous || quota.reset > previous.reset) account.quota = quota;
        else if (!previous.reset && !quota.reset) {
          account.quota = {
            ...(previous.at > quota.at ? previous : quota),
            candidateUntil: Math.max(previous.candidateUntil ?? 0, quota.candidateUntil ?? 0),
            probeUntil: Math.max(previous.probeUntil ?? 0, quota.probeUntil ?? 0),
          };
        }
      }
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
