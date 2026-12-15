import type {
  OrchestrationV2TurnItem,
  ProviderInstanceId,
  RunAttemptId,
  ServerProvider,
  ThreadId,
  TurnItemId,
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
  "id" | "status" | "retry" | "failure" | "updatedAt"
>;

const pressureCodes = new Set([
  "serverOverloaded",
  "429",
  "api_error_529",
  "overloaded",
  "rate_limit",
]);

type LimitSignal = FailureItem | { readonly resetAt: string; readonly updatedAt: DateTime.Utc };

function retryAt(item: LimitSignal, rateLimited: boolean, timedRetries?: Map<TurnItemId, number>) {
  if ("resetAt" in item) {
    const at = DateTime.toEpochMillis(item.updatedAt);
    return { at, reset: Date.parse(item.resetAt), until: at };
  }
  const previous = timedRetries?.get(item.id);
  timedRetries?.delete(item.id);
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
  // A terminal can retain a retry for an unrelated error. Only suppress the
  // fallback if this run already applied the same retry's pressure deadline.
  if (item.retry?.retryDelayMs != null) {
    if (item.status === "running") {
      timedRetries?.set(item.id, item.retry.attempt);
      return { at, reset, until: at + item.retry.retryDelayMs };
    }
    if (previous === item.retry.attempt) return { at, reset, until: at };
  }
  return { at, reset, until: reset > at ? at : at + BACKOFF_MS };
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
  readonly capacity: number;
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

function loginChanged(previous: ServerProvider["auth"], auth: ServerProvider["auth"]) {
  return (
    auth.status === "authenticated" &&
    ((auth.type && previous.type && auth.type !== previous.type) ||
      auth.endpoint !== previous.endpoint ||
      (auth.email && previous.email && auth.email !== previous.email) ||
      (auth.profileId && previous.profileId && auth.profileId !== previous.profileId) ||
      (auth.workspaceId && previous.workspaceId && auth.workspaceId !== previous.workspaceId))
  );
}

function checkedAt(provider: ServerProvider) {
  return Math.max(
    Date.parse(provider.checkedAt),
    Date.parse(provider.usageLimits?.checkedAt ?? "") || 0,
  );
}

function reconcileQuota(
  hold: QuotaHold,
  provider: ServerProvider,
  now: number,
): QuotaHold | undefined {
  const { auth, usageLimits } = provider;
  if (hold.auth && checkedAt(provider) > hold.at && loginChanged(hold.auth, auth)) return;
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
  readonly launches: Map<RunAttemptId, { launchedAt: number; acceptedAt?: number }>;
}

function enqueue(parent: ThreadId, job: Job) {
  const { pending } = job.account;
  const jobs = pending.get(parent);
  if (jobs) jobs.add(job);
  else pending.set(parent, new Set([job]));
  return job;
}

function limit(account: Account, now: number, until = now) {
  account.pressure = transition(account.pressure, now, {
    type: "limited",
    until,
    recent: account.launches.size,
  });
}

function nextJob({ pending, modelResets }: Account) {
  for (const [parent, jobs] of pending) {
    for (const job of jobs) {
      const { model } = job;
      if (
        model &&
        modelResets.size &&
        (modelResets.has(model) ||
          modelResets
            .values()
            .some((hold) => typeof hold.model === "object" && windowLimitsModel(hold.model, model)))
      )
        continue;
      return { parent, jobs, job };
    }
  }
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
      context?: {
        readonly timedRetries: Map<TurnItemId, number>;
        readonly rateLimited?: boolean;
        readonly modelCooldown?:
          | {
              model: string;
              resetAt: string;
              accountResetAt?: string | null | undefined;
            }
          | undefined;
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
  const wake = yield* Queue.sliding<void>(1);
  const signal = Queue.offer(wake, undefined).pipe(Effect.asVoid);
  const accountKey = Effect.fn("DelegateLaunches.accountKey")(function* (
    id: ProviderInstanceId,
    cached?: ServerProvider,
  ) {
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
      if (cached) auth = cached.auth;
      else if (providers)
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

  // Several instances can share a login. Reconcile it once so an older
  // alias cannot undo a newer usage report in the same registry update.
  const accountSnapshots = Effect.fn("DelegateLaunches.accountSnapshots")(function* (
    snapshots: readonly ServerProvider[],
  ) {
    const keys = new Map<ProviderInstanceId, string>();
    const latest = new Map<string, ServerProvider>();
    const logins = new Map<string, ServerProvider>();
    for (const snapshot of snapshots) {
      const key = yield* accountKey(snapshot.instanceId, snapshot);
      keys.set(snapshot.instanceId, key);
      const login = logins.get(key);
      if (
        snapshot.auth.status === "authenticated" &&
        (!login || checkedAt(snapshot) > checkedAt(login))
      )
        logins.set(key, snapshot);
      const usage = snapshot.usageLimits;
      if (
        usage?.windows.length &&
        usage.checkedAt > (latest.get(key)?.usageLimits?.checkedAt ?? "")
      )
        latest.set(key, snapshot);
    }
    // A failed alias probe has no allowance evidence. It can still report
    // a switch away from the login that owns an existing hold.
    for (const [key, login] of logins) {
      const report = latest.get(key);
      const account = accounts.get(key);
      const auth = account?.quota?.auth ?? account?.modelResets.values().next().value?.auth;
      if (
        !report ||
        (checkedAt(login) > checkedAt(report) && loginChanged(auth ?? report.auth, login.auth))
      )
        latest.set(key, login);
    }
    return { keys, latest };
  });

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
          if (!accounts.values().some((a) => a.quota || a.modelResets.size || a.pending.size))
            return;
          const now = yield* Clock.currentTimeMillis;
          const { keys, latest } = yield* accountSnapshots(snapshots);
          for (const [key, account] of accounts) {
            for (const [parent, jobs] of account.pending) {
              for (const job of jobs) {
                const next = keys.get(job.instanceId);
                if (!next || next === key) continue;
                jobs.delete(job);
                job.account = accountFor(next);
                enqueue(parent, job);
              }
              if (!jobs.size) account.pending.delete(parent);
            }
          }
          for (const [key, provider] of latest) {
            const account = accounts.get(key);
            if (!account) continue;
            const hold = account.quota;
            reconcileModels(account, provider, now, hold?.at ?? Infinity);
            if (!hold) continue;
            const quota = reconcileQuota(hold, provider, now);
            if (quota === hold) continue;
            if (quota) {
              account.quota = quota;
              if (quota.reset && account.pressure.phase === "healthy") limit(account, now);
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
    const starting = new Map<Account, number>();
    for (const account of accounts.values()) {
      for (const [id, { launchedAt, acceptedAt }] of account.launches) {
        const until = (acceptedAt ?? launchedAt) + OBSERVATION_MS;
        if (until > now) deadline = Math.min(deadline, until);
        if (acceptedAt === undefined) {
          if (until > now) occupied++;
          starting.set(account, (starting.get(account) ?? 0) + 1);
        } else if (until <= now) {
          account.launches.delete(id);
          account.pressure = transition(account.pressure, now, { type: "success", launchedAt });
        }
      }
    }
    for (const [key, account] of accounts) {
      const { launches, pending } = account;
      for (const [model, { reset }] of account.modelResets) {
        if (reset > now) deadline = Math.min(deadline, reset);
        else {
          account.modelResets.delete(model);
          limit(account, now);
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
      if (pressure.phase === "recovering" && launches.size >= pressure.limit) continue;
      if (pressure.phase === "recovering" && pressure.nextAt > now) {
        deadline = Math.min(deadline, pressure.nextAt);
        continue;
      }
      const selected = nextJob(account);
      if (!selected) continue;
      const { parent, jobs, job } = selected;
      const local = starting.get(account) ?? 0;
      if (occupied >= job.capacity || local >= job.capacity) continue;
      jobs.delete(job);
      pending.delete(parent);
      if (jobs.size) pending.set(parent, jobs);
      accounts.delete(key);
      accounts.set(key, account);
      occupied++;
      starting.set(account, local + 1);
      launches.set(job.attemptId, { launchedAt: now });
      deadline = Math.min(deadline, now + OBSERVATION_MS);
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
        const capacity = slot.capacity;
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const account = accountFor(key);
            return enqueue(parent, { instanceId, model, account, attemptId, capacity, ready });
          }),
          (job) =>
            Effect.gen(function* () {
              const { account } = job;
              const jobs = account.pending.get(parent);
              if (jobs?.delete(job)) {
                if (!jobs.size) account.pending.delete(parent);
              } else if (account.launches.get(attemptId)?.acceptedAt === undefined) {
                account.launches.delete(attemptId);
              }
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
      for (const account of accounts.values()) {
        const launch = account.launches.get(attemptId);
        if (!launch || launch.acceptedAt !== undefined) continue;
        launch.acceptedAt = yield* Clock.currentTimeMillis;
        return yield* signal;
      }
    }),
    observe: Effect.fn("DelegateLaunches.observe")(function* (instanceId, item, context) {
      const timing = retryAt(item, context?.rateLimited === true, context?.timedRetries);
      if (!timing) return;
      const modelCooldown = context?.modelCooldown;
      const { at, until } = timing;
      const reset = modelCooldown
        ? Date.parse(modelCooldown.accountResetAt ?? "") || 0
        : timing.reset;
      const now = yield* Clock.currentTimeMillis;
      const checkQuota =
        reset > now ||
        modelCooldown?.accountResetAt === null ||
        (!modelCooldown && "failure" in item && item.failure.class === "usage_limit");
      if (!checkQuota && !modelCooldown) {
        limit(accountFor(yield* accountKey(instanceId)), now, until);
        return yield* signal;
      }
      const snapshots = providers ? yield* providers.getProviders : [];
      const { keys, latest } = yield* accountSnapshots(snapshots);
      const key = keys.get(instanceId) ?? (yield* accountKey(instanceId));
      const current = latest.get(key);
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
      const account = accountFor(key);
      if (modelCooldown) {
        const { model, resetAt } = modelCooldown;
        const end = Date.parse(resetAt);
        if (end > Math.max(now, account.modelResets.get(model)?.reset ?? 0))
          account.modelResets.set(model, { model, reset: end, at, auth: provider?.auth });
      }
      if (current) reconcileModels(account, current, now, at);
      if (!checkQuota) return yield* signal;
      const quota = current ? reconcileQuota(hold, current, now) : hold;
      if (restoring && !quota) return yield* signal;
      if (quota) {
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
      limit(account, now, until);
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
