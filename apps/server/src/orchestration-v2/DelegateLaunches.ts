import type { RunAttemptId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import {
  type UsageReport,
  usageProbeTime,
  usageReports,
  usageWindowTime,
  workspaceUsage,
} from "@t3tools/provider-core/server/usageLimits";
import {
  antigravityModelPool,
  antigravityWindowPool,
  exhaustedUsageWindow,
  windowLimitsModel,
} from "@t3tools/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as Scope from "effect/Scope";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import type { EffectOutboxError } from "./EffectOutbox.ts";

// A provider accepts a turn before it sends the first retry. Count recent launches
// beyond that receipt, but never hold a permit for the lifetime of a waiting parent.
const OBSERVATION_MS = 30_000;
const MAX_RECOVERY_WINDOW = 24;
const BACKOFF_MS = 2_000;
const DEFAULT_USAGE_LIMIT_COOLDOWN_MS = 5 * 60_000;
const AUTO_RESUME_QUEUE_WAIT_MS = 60_000;

export class DelegatedTurnStartTimeout extends Schema.TaggedError<DelegatedTurnStartTimeout>()(
  "DelegatedTurnStartTimeout",
  {},
) {
  override get message() {
    return "The provider did not start the delegated turn within 30 seconds.";
  }
}

export const boundDelegatedTurnStart = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.timeoutOrElse({
      duration: "30 seconds",
      orElse: () => Effect.fail(new DelegatedTurnStartTimeout()),
    }),
  );

type Pressure =
  | { readonly phase: "healthy" }
  | {
      readonly phase: "probing" | "recovering";
      readonly limit: number;
      readonly nextAt: number;
      readonly blockedUntil: number;
      readonly reducedAt: number;
    };

type FailureItem = Pick<
  Extract<OrchestrationV2TurnItem, { type: "error" }>,
  "id" | "providerThreadId" | "startedAt" | "status" | "retry" | "failure" | "updatedAt"
>;

const pressureCodes = new Set([
  "serverOverloaded",
  "429",
  "api_error_529",
  "overloaded",
  "rate_limit",
  "provider.rate-limit",
]);

type LimitSignal =
  | FailureItem
  | { readonly resetAt: string | null; readonly updatedAt: DateTime.Utc; readonly model: string };

function retryAt(item: LimitSignal, rateLimited: boolean, timedRetries?: Map<string, number>) {
  if ("resetAt" in item) {
    const at = DateTime.toEpochMillis(item.updatedAt);
    return { at, reset: item.resetAt ? Date.parse(item.resetAt) : 0, until: at };
  }
  // A Codex continuation's failed retry row and terminal can have different
  // native turn IDs. The provider thread and retry start survive both.
  const key =
    item.providerThreadId && item.startedAt
      ? `${item.providerThreadId}\0${DateTime.toEpochMillis(item.startedAt)}`
      : item.id;
  if (item.status !== "failed") timedRetries?.delete(key);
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
      timedRetries?.set(key, item.retry.attempt);
      return { at, reset, until: at + item.retry.retryDelayMs };
    }
    if (timedRetries?.get(key) === item.retry.attempt) return { at, reset, until: at };
  }
  return { at, reset, until: reset > at ? at : at + BACKOFF_MS };
}

function transition(
  state: Pressure,
  now: number,
  event:
    | { type: "probe" }
    | { type: "limited"; until: number; recent: number }
    | { type: "quota-opened" }
    | { type: "launch" }
    | { type: "success"; launchedAt: number },
): Pressure {
  if (event.type === "probe")
    return state.phase === "healthy"
      ? { phase: "probing", limit: 1, reducedAt: now, blockedUntil: now, nextAt: now }
      : state;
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
    return state.phase === "probing"
      ? { phase: "healthy" }
      : { ...state, blockedUntil: Math.max(now, state.blockedUntil) };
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

export interface DelegateQuotaBlock {
  readonly resetsAt: string | null;
}

interface QuotaDeadline extends DelegateQuotaBlock {
  readonly until: number;
}

function laterQuota(
  first: QuotaDeadline | undefined,
  second: QuotaDeadline | undefined,
): QuotaDeadline | undefined {
  if (first === undefined) return second;
  if (second === undefined) return first;
  return first.until >= second.until ? first : second;
}

export type DelegateLaunchOutcome =
  | { readonly kind: "granted" }
  | { readonly kind: "quota_exhausted"; readonly quota: DelegateQuotaBlock };

interface Job {
  readonly checkout: string | undefined;
  readonly instanceId: ProviderInstanceId;
  readonly model: string | undefined;
  provider: ServerProvider | undefined;
  readonly quotaWaitUntil: number | undefined;
  account: Account;
  readonly attemptId: RunAttemptId;
  readonly slot: LaunchSlot;
  readonly parent: ThreadId;
  readonly arrival: number;
  parentTurn: number;
  grantOrder?: number;
  ready: Deferred.Deferred<DelegateLaunchOutcome>;
}

type QuotaHoldModel =
  | string
  | Pick<ServerProviderUsageWindow, "id" | "modelIds">
  | { readonly antigravityPool: "gemini" | "3p" };

interface QuotaHold {
  readonly model?: QuotaHoldModel;
  readonly probeUntil?: number;
  readonly candidateUntil?: number;
  readonly auth: ServerProvider["auth"] | undefined;
  readonly at: number;
  readonly reset: number;
  readonly inferred?: boolean;
}

function quotaDeadline(hold: QuotaHold | undefined) {
  return Math.max(hold?.probeUntil ?? 0, hold?.reset ?? 0);
}

function canWaitForQuota(quota: QuotaDeadline, waitUntil: number | undefined): boolean {
  return waitUntil !== undefined && quota.resetsAt !== null && quota.until <= waitUntil;
}

function quotaFromHold(hold: QuotaHold | undefined, now: number): QuotaDeadline | undefined {
  if (hold === undefined || hold.reset <= now) return undefined;
  const inferred = hold.inferred === true;
  const resetsAt = inferred ? null : DateTime.formatIso(DateTime.makeUnsafe(hold.reset));
  return { resetsAt, until: hold.reset };
}

function matchesHoldModel(
  holdModel: QuotaHoldModel | undefined,
  model: string,
  provider?: Pick<ServerProvider, "models">,
): boolean {
  if (holdModel === undefined) return false;
  if (typeof holdModel === "string") return holdModel === model;
  if ("antigravityPool" in holdModel) {
    return antigravityModelPool(provider, model) === holdModel.antigravityPool;
  }
  return holdModel.modelIds?.includes(model) ?? windowLimitsModel(holdModel, model);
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

function checkedAt(provider: UsageReport) {
  const probe = provider.partial ? 0 : Date.parse(usageProbeTime(provider, "workspace") ?? "") || 0;
  if (provider.driver === "codex" && provider.auth.workspaceId && provider.usageLimits)
    return probe;
  return Math.max(Date.parse(provider.checkedAt), probe);
}

function updateLogin(account: Account, report: UsageReport) {
  const { auth } = report;
  if (auth.status !== "authenticated") return;
  const at = checkedAt(report);
  const previous = account.login;
  if (previous && at <= previous.at) return;
  const switched = previous && loginChanged(previous.auth, auth);
  if (switched) {
    // Only unaccepted starts still occupy a worker. Accepted attempts are
    // observation samples for the previous login.
    for (const [id, launch] of account.launches) {
      if (launch.acceptedAt !== undefined) account.launches.delete(id);
      else launch.phase = "stale";
    }
    // Startup candidates need a check of the current login, even if the cached login changed.
    if (account.quota?.candidateUntil === undefined) delete account.quota;
    account.modelResets.clear();
    account.clearedWindows.clear();
    if (account.pressure.phase !== "probing") account.pressure = { phase: "healthy" };
  }
  // A failed allowance probe can still confirm the email but omit the workspace.
  account.login = { auth: switched ? auth : { ...previous?.auth, ...auth }, at };
}

function reconcileQuota(
  hold: QuotaHold,
  reports: readonly UsageReport[],
  now: number,
): QuotaHold | undefined {
  const { model } = hold;
  let next: QuotaHold | undefined = hold;
  let confirmedAt = hold.at;
  for (const provider of reports) {
    const { auth, usageLimits } = provider;
    if (hold.auth && checkedAt(provider) > hold.at && loginChanged(hold.auth, auth)) return;
    if (!usageLimits || Date.parse(usageLimits.checkedAt) <= hold.at) continue;
    // A subscription check cannot confirm a stored limit for an API key.
    if (
      hold.candidateUntil !== undefined &&
      auth.type === "apiKey" &&
      auth.status === "authenticated" &&
      usageLimits.unavailable?.reason === "unsupported"
    )
      return;
    const workspace =
      typeof model !== "string" &&
      !(typeof model === "object" && model !== null && "antigravityPool" in model) &&
      provider.driver === "opencode" &&
      usageLimits.credentialFingerprint?.startsWith("workspace:");
    if (!workspace && !usageLimits.windows.length) continue;
    const confirmed =
      !provider.partial &&
      (!usageLimits.unavailable || (workspace && usageLimits.unavailable.reason === "unsupported"));
    if (typeof model === "object" && model !== null && "antigravityPool" in model) {
      const poolWindows = usageLimits.windows.filter(
        (candidate) => antigravityWindowPool(candidate.id) === model.antigravityPool,
      );
      if (poolWindows.length === 0) continue;
      if (confirmed) confirmedAt = Date.parse(usageLimits.checkedAt);
      const exhausted = poolWindows
        .filter((candidate) => {
          const reset = Date.parse(candidate.resetsAt ?? "");
          return (
            candidate.overageAllowed !== true &&
            candidate.usedPercent >= 100 &&
            (!candidate.resetsAt || !Number.isFinite(reset) || reset > now)
          );
        })
        .sort(
          (a, b) => (Date.parse(b.resetsAt ?? "") || 0) - (Date.parse(a.resetsAt ?? "") || 0),
        )[0];
      if (!exhausted) {
        if (confirmed) next = undefined;
        continue;
      }
      const reset = Date.parse(exhausted.resetsAt ?? "");
      if (!Number.isFinite(reset) || (!confirmed && reset <= (next?.reset ?? 0))) continue;
      next = { at: confirmedAt, auth, reset, model };
      continue;
    }
    const window =
      model === undefined
        ? exhaustedUsageWindow(provider, now, null)
        : usageLimits.windows.find((candidate) =>
            typeof model === "string"
              ? !windowLimitsModel(candidate, null) && windowLimitsModel(candidate, model)
              : candidate.id === model.id,
          );
    // A workspace lists its Go plan and all budgets. A gateway needs an explicit refill.
    if (model !== undefined && !window && !workspace) continue;
    if (confirmed) confirmedAt = Date.parse(usageLimits.checkedAt);
    const reset = Date.parse(window?.resetsAt ?? "");
    if (!window || window.usedPercent < 100 || reset <= now) {
      if (confirmed) next = undefined;
      continue;
    }
    if (!Number.isFinite(reset) || (!confirmed && reset <= (next?.reset ?? 0))) continue;
    next = {
      at: confirmedAt,
      auth,
      reset,
      ...(model !== undefined && { model: typeof model === "string" ? model : window }),
    };
  }
  return next;
}

interface Account {
  login?: { auth: ServerProvider["auth"]; at: number };
  quota?: QuotaHold;
  pressure: Pressure;
  readonly modelResets: Map<string, QuotaHold>;
  readonly clearedWindows: Map<string, { startedAt: number; until: number }>;
  readonly pending: Set<Job>;
  readonly launches: Map<
    RunAttemptId,
    {
      launchedAt: number;
      acceptedAt?: number;
      phase: "granted" | "starting" | "stale";
      checkout: string | undefined;
    }
  >;
}

// OpenCode routes provider/model names to separate upstream credentials.
// Its Console usage snapshot cannot lift another provider's deadline.
function launchKey(binding: string, model: string | undefined) {
  if (!binding.startsWith("opencode:") || !model?.includes("/")) return binding;
  const upstream = model.slice(0, model.indexOf("/"));
  return upstream === "opencode" ? binding : `${binding}\0${upstream}`;
}

function openCodePools(instanceId: ProviderInstanceId, window: ServerProviderUsageWindow) {
  const models = window.modelIds ?? window.providerIds?.map((id) => `${id}/`) ?? ["opencode-go/"];
  return new Set(models.map((model) => launchKey(`opencode:\0${instanceId}`, model)));
}

function recentLaunches(account: Account) {
  return account.launches
    .values()
    .reduce((n, launch) => (launch.phase === "starting" ? n + 1 : n), 0);
}

function limit(account: Account, now: number, until = now) {
  account.pressure = transition(account.pressure, now, {
    type: "limited",
    until,
    recent: recentLaunches(account),
  });
}

function activeModelHold(
  { modelResets }: Account,
  model: string | undefined,
  provider: Pick<ServerProvider, "models"> | undefined,
  now: number,
): QuotaHold | undefined {
  if (!model || !modelResets.size) return undefined;
  let latest: QuotaHold | undefined;
  for (const hold of modelResets.values()) {
    if (hold.reset <= now) continue;
    if (!matchesHoldModel(hold.model, model, provider)) continue;
    if (latest === undefined || hold.reset > latest.reset) latest = hold;
  }
  return latest;
}

function nextJob(account: Account, waiting: ReadonlySet<string>, quotaWaiting: ReadonlySet<Job>) {
  // Siblings can inherit different rotation positions when two login queues merge.
  const heads = new Map<ThreadId, Job>();
  let retry: Job | undefined;
  for (const job of account.pending) {
    if (job.checkout && waiting.has(job.checkout)) continue;
    if (quotaWaiting.has(job)) continue;
    if (job.grantOrder !== undefined) {
      if (job.grantOrder < (retry?.grantOrder ?? Infinity)) retry = job;
      continue;
    }
    const first = heads.get(job.parent);
    if (!first || job.arrival < first.arrival) heads.set(job.parent, job);
  }
  if (retry) return retry;
  let selected: Job | undefined;
  for (const job of heads.values()) {
    if (!selected || job.parentTurn < selected.parentTurn) selected = job;
  }
  return selected;
}

export class DelegateLaunches extends Context.Service<
  DelegateLaunches,
  {
    readonly activeQuotaLimit: (
      instanceId: ProviderInstanceId,
      model?: string | null,
      provider?: ServerProvider,
    ) => Effect.Effect<DelegateQuotaBlock | undefined>;
    readonly acquire: (
      instanceId: ProviderInstanceId,
      parent: ThreadId,
      attemptId: RunAttemptId,
      slot: LaunchSlot,
      model?: string,
      checkout?: string,
      options?: { readonly waitOnQuota: boolean },
    ) => Effect.Effect<
      {
        readonly outcome: DelegateLaunchOutcome;
        readonly valid: Effect.Effect<boolean>;
        readonly retry: Effect.Effect<DelegateLaunchOutcome, EffectOutboxError>;
      },
      EffectOutboxError,
      Scope.Scope
    >;
    readonly accepted: (attemptId: RunAttemptId) => Effect.Effect<void>;
    readonly observe: (
      instanceId: ProviderInstanceId,
      item: LimitSignal,
      context?: {
        readonly timedRetries?: Map<string, number>;
        readonly isUsageLoginCurrent?:
          | ((retryLogin?: ServerProvider["auth"]) => boolean)
          | undefined;
        readonly model?: string;
        readonly rateLimited?: boolean;
        readonly modelCooldown?:
          | {
              model: string;
              resetAt: string | null;
              windowId?: string | undefined;
              accountResetAt?: string | null | undefined;
            }
          | undefined;
      },
    ) => Effect.Effect<void>;
    readonly finish: (
      attemptId: RunAttemptId,
      succeeded: boolean,
      context?: {
        readonly instanceId: ProviderInstanceId;
        readonly model?: string | undefined;
        readonly startedAt?: number | undefined;
      },
    ) => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/DelegateLaunches") {}

const make = Effect.gen(function* () {
  const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const providers = Option.getOrUndefined(
    yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry),
  );
  const accounts = new Map<string, Account>();
  const windowCheckedAt = (provider: ServerProvider, window: ServerProviderUsageWindow) =>
    Date.parse(usageWindowTime(provider, window) ?? "");
  const windowDeadline = (provider: ServerProvider, window: ServerProviderUsageWindow) => {
    const reset = Date.parse(window.resetsAt ?? "");
    return Number.isFinite(reset)
      ? reset
      : windowCheckedAt(provider, window) + DEFAULT_USAGE_LIMIT_COOLDOWN_MS;
  };
  const wasCleared = (
    account: Account | undefined,
    provider: ServerProvider,
    window: ServerProviderUsageWindow,
  ) => windowCheckedAt(provider, window) < (account?.clearedWindows.get(window.id)?.startedAt ?? 0);
  const snapshotQuota = (
    provider: ServerProvider | undefined,
    account: Account | undefined,
    model: string | null,
    now: number,
  ): QuotaDeadline | undefined => {
    const usageLimits = provider?.usageLimits;
    if (usageLimits === undefined || provider === undefined) return undefined;
    const inferred = new Set<ServerProviderUsageWindow>();
    const windows = usageLimits.windows.map((window) => {
      if (window.usedPercent < 100) return window;
      if (wasCleared(account, provider, window)) return { ...window, usedPercent: 0 };
      if (Number.isFinite(Date.parse(window.resetsAt ?? ""))) return window;
      const until = windowDeadline(provider, window);
      if (!Number.isFinite(until) || until <= now) return { ...window, usedPercent: 0 };
      const bounded = { ...window, resetsAt: DateTime.formatIso(DateTime.makeUnsafe(until)) };
      inferred.add(bounded);
      return bounded;
    });
    const window = exhaustedUsageWindow(
      { ...provider, usageLimits: { ...usageLimits, windows } },
      now,
      model,
    );
    if (window === undefined) return undefined;
    return {
      resetsAt: inferred.has(window) ? null : (window.resetsAt ?? null),
      until: Date.parse(window.resetsAt ?? ""),
    };
  };
  const knownAccounts = new WeakMap<ProviderInstance, string>();
  const wake = yield* Queue.sliding<void>(1);
  const signal = Queue.offer(wake, undefined).pipe(Effect.asVoid);
  const cachedProvider = (id: ProviderInstanceId) =>
    providers
      ? Effect.map(providers.getProviders, (snapshots) =>
          snapshots.find((p) => p.instanceId === id),
        )
      : Effect.undefined;
  const accountKey = Effect.fn("DelegateLaunches.accountKey")(function* (
    id: ProviderInstanceId,
    cached?: ServerProvider,
  ) {
    const instance = yield* instances.getInstance(id);
    const binding = instance?.auth?.credentialBinding;
    const individual = `instance:\0${id}`;
    if (instance?.driverKind === "opencode") return { key: `opencode:\0${id}`, provider: cached };
    if (!instance || !binding) return { key: individual, provider: cached };
    const shared = `binding:\0${instance.driverKind}\0${binding.owner}\0${instance.usageLimitKey ?? binding.key}`;
    if (binding.owner === "t3")
      return { key: shared, provider: cached ?? (yield* instance.snapshot.getSnapshot) };
    // The driver can confirm a new login before registry enrichment finishes.
    const provider = yield* instance.snapshot.getSnapshot;
    const known = knownAccounts.get(instance);
    let { auth } = provider;
    // A failed probe omits the auth type. Keep the last known override for
    // this instance so a missing API key classification cannot bypass a retry.
    if (auth.status === "unknown" && !auth.type && !auth.endpoint) {
      if (known) return { key: known, provider };
      // Cached auth can route a startup check, but cannot confirm who sent a live retry.
      auth =
        cached?.auth ??
        (providers && (yield* providers.getProviders).find((p) => p.instanceId === id)?.auth) ??
        auth;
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
    const previous = known && known !== key ? accounts.get(known) : undefined;
    if (previous && !previous.login) {
      // First discovery can move this instance between API key and subscription queues.
      const account = accountFor(key);
      if (previous.quota && (!account.quota || previous.quota.reset > account.quota.reset))
        account.quota = previous.quota;
      if (
        account.pressure.phase === "healthy" ||
        (previous.pressure.phase === "recovering" &&
          previous.pressure.blockedUntil > account.pressure.blockedUntil)
      )
        account.pressure = previous.pressure;
    }
    knownAccounts.set(instance, key);
    return { key, provider };
  });
  const accountFor = (key: string) => {
    const existing = accounts.get(key);
    if (existing) return existing;
    const account: Account = {
      pressure: { phase: "healthy" },
      modelResets: new Map(),
      clearedWindows: new Map(),
      pending: new Set(),
      launches: new Map(),
    };
    accounts.set(key, account);
    return account;
  };

  // The driver can see a new login before the registry publishes it. Move older
  // waiters before granting a new arrival the checkout under the new login.
  const movePending = (bindingFor: (id: ProviderInstanceId) => string | undefined) => {
    for (const [key, account] of accounts) {
      for (const job of account.pending) {
        const binding = bindingFor(job.instanceId);
        if (!binding) continue;
        const next = launchKey(binding, job.model);
        if (next === key) continue;
        account.pending.delete(job);
        job.account = accountFor(next);
        job.account.pending.add(job);
      }
    }
  };

  const accountSnapshots = Effect.fn("DelegateLaunches.accountSnapshots")(function* (
    snapshots: readonly ServerProvider[],
  ) {
    const sources = new Map<ProviderInstanceId, { key: string; provider: ServerProvider }>();
    for (const snapshot of snapshots) {
      const { key, provider } = yield* accountKey(snapshot.instanceId, snapshot);
      sources.set(snapshot.instanceId, { key, provider: provider ?? snapshot });
    }
    const latest = new Map<string, UsageReport[]>();
    for (const report of sources.values().flatMap(({ provider }) => usageReports(provider))) {
      const { key } = sources.get(report.instanceId)!;
      const { usageLimits } = report;
      if (report.driver === "opencode" && usageLimits) {
        // A Console budget can cover several upstreams, or selected models on each.
        const pools = new Map<string, ServerProviderUsageWindow[]>();
        const go = launchKey(key, "opencode-go/");
        pools.set(go, []);
        const held = new Map<string, QuotaHold>();
        // A workspace switch can remove coverage for an entire upstream.
        for (const [pool, account] of accounts) {
          if (!account.modelResets.size || (pool !== key && !pool.startsWith(`${key}\0`))) continue;
          for (const [id, hold] of account.modelResets) held.set(id, hold);
          // A failed provider listing leaves all-spend budgets without aliases.
          pools.set(
            pool,
            usageLimits.windows.filter(
              (w) => w.providerIds?.length === 0 && account.modelResets.has(w.id),
            ),
          );
        }
        for (const window of usageLimits.windows) {
          const previous = held.get(window.id);
          for (const pool of openCodePools(report.instanceId, window)) {
            // A budget can move to an entirely new set of aliases in one refresh.
            if (
              previous &&
              window.usedPercent >= 100 &&
              !accounts.get(pool)?.modelResets.has(window.id)
            )
              accountFor(pool).modelResets.set(window.id, previous);
            const windows = pools.get(pool) ?? [];
            windows.push(window);
            pools.set(pool, windows);
          }
        }
        for (const [pool, windows] of pools) {
          const source =
            pool === go ? usageLimits : (workspaceUsage.get(usageLimits) ?? usageLimits);
          latest.set(pool, [{ ...report, usageLimits: { ...source, windows } }]);
        }
      } else {
        const reports = latest.get(key);
        if (reports) reports.push(report);
        else latest.set(key, [report]);
      }
    }
    for (const [key, reports] of latest) {
      if (reports.length === 1) continue;
      const login = reports
        .filter((p) => p.auth.status === "authenticated")
        .sort((a, b) => checkedAt(b) - checkedAt(a))[0];
      // Start with the last complete probe. Later ticks can extend the wait
      // but cannot prove that another allowance has refilled.
      const current = reports
        .filter((p) => !login || !loginChanged(p.auth, login.auth))
        .sort((a, b) =>
          (a.usageLimits?.checkedAt ?? "").localeCompare(b.usageLimits?.checkedAt ?? ""),
        );
      const full = current.findLastIndex(
        (p) => p.usageLimits?.windows.length && !p.partial && !p.usageLimits.unavailable,
      );
      latest.set(key, full > 0 ? current.slice(full) : current);
    }
    return { sources, latest };
  });

  const reconcileHolds = (account: Account, reports: readonly UsageReport[], now: number) => {
    reports = currentReports(account, reports);
    let changed = false;
    const { modelResets, quota: hold } = account;
    if (hold !== undefined) {
      const quota = reconcileQuota(hold, reports, now);
      if (quota !== hold) {
        changed = true;
        if (quota) {
          account.quota = quota;
          if (quota.reset && account.pressure.phase !== "recovering") limit(account, now);
        } else {
          delete account.quota;
          account.pressure = transition(account.pressure, now, { type: "quota-opened" });
        }
      }
    }
    for (const [key, hold] of modelResets) {
      const next = reconcileQuota(hold, reports, now);
      if (next === hold) continue;
      changed = true;
      if (next) modelResets.set(key, next);
      else {
        modelResets.delete(key);
        if (account.pending.size) limit(account, now);
      }
    }
    return changed;
  };

  const currentReports = (account: Account, reports: readonly UsageReport[]) =>
    account.clearedWindows.size === 0
      ? reports
      : reports.map((report) => {
          const { usageLimits } = report;
          if (!usageLimits) return report;
          const windows = usageLimits.windows.map((window) =>
            wasCleared(account, report, window) ? { ...window, usedPercent: 0 } : window,
          );
          return { ...report, usageLimits: { ...usageLimits, windows } };
        });

  const refreshHolds = Effect.fn("DelegateLaunches.refreshHolds")(function* (
    account: Account | undefined,
    provider: ServerProvider | undefined,
    now: number,
  ) {
    if (!account || !provider) return;
    const reports = usageReports(provider);
    for (const report of reports) updateLogin(account, report);
    if (reconcileHolds(account, reports, now)) yield* signal;
  });

  const discoverModelHolds = (
    account: Account,
    reports: readonly UsageReport[],
    now: number,
    since: number,
  ) => {
    const { modelResets } = account;
    for (const hold of modelResets.values()) {
      since = Math.min(since, hold.at);
    }
    // Startup has the failed instance and deadline but no reliable model.
    // Recover the actual scope from the current login's named allowances.
    const current = currentReports(account, reports);
    for (const provider of current) {
      const { usageLimits } = provider;
      if (!usageLimits) continue;
      for (const window of usageLimits.windows) {
        if (window.usedPercent < 100 || modelResets.has(window.id)) continue;
        if (provider.driver === "antigravity") {
          const pool = antigravityWindowPool(window.id);
          if (pool !== undefined) {
            const poolKey = `antigravity:${pool}`;
            if (modelResets.has(poolKey) || Date.parse(usageLimits.checkedAt) <= since) continue;
            const next = reconcileQuota(
              { model: { antigravityPool: pool }, auth: undefined, at: since, reset: 0 },
              current,
              now,
            );
            if (next?.reset) modelResets.set(poolKey, next);
            continue;
          }
        }
        const budget = provider.driver === "opencode" && (window.modelIds || window.providerIds);
        if (!budget && windowLimitsModel(window, null)) continue;
        // Claude can publish a rejected window before the terminal identifies
        // the model. Match both the family and reset before using older evidence.
        if (Date.parse(usageLimits.checkedAt) <= since) {
          if (budget) continue;
          const hold = modelResets
            .values()
            .find(
              (candidate) =>
                typeof candidate.model === "string" &&
                candidate.reset === Date.parse(window.resetsAt ?? "") &&
                windowLimitsModel(window, candidate.model),
            );
          if (hold) modelResets.set(window.id, { ...hold, model: window });
          continue;
        }
        const next = reconcileQuota(
          { model: window, auth: undefined, at: since, reset: 0 },
          current,
          now,
        );
        if (!next?.reset) continue;
        if (budget) {
          for (const pool of openCodePools(provider.instanceId, window))
            accountFor(pool).modelResets.set(window.id, next);
        } else modelResets.set(window.id, next);
      }
    }
  };

  // A credit redemption or new sign-in can release a quota hold early. The
  // provider's retry delay remains independent of its quota window.
  if (providers)
    yield* providers.streamChanges.pipe(
      Stream.runForEach((snapshots) =>
        Effect.gen(function* () {
          if (!accounts.size) return;
          const now = yield* Clock.currentTimeMillis;
          const { sources, latest } = yield* accountSnapshots(snapshots);
          movePending((id) => sources.get(id)?.key);
          for (const account of accounts.values()) {
            for (const job of account.pending) {
              const snapshot = sources.get(job.instanceId)?.provider;
              if (snapshot) job.provider = snapshot;
            }
          }
          for (const [key, reports] of latest) {
            const account = accounts.get(key);
            if (!account) continue;
            for (const report of reports) updateLogin(account, report);
            const since = account.quota?.at ?? Infinity;
            reconcileHolds(account, reports, now);
            discoverModelHolds(account, reports, now, since);
          }
          yield* signal;
        }),
      ),
      Effect.forkScoped,
    );

  let sequence = 0;
  const dispatch = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    let deadline = Infinity;
    // A slow boot stops occupying a shared worker slot after the outbox
    // escape time, but still counts against its own account until acceptance.
    let occupied = 0;
    const starting = new Map<Account, number>();
    // Checkout leases are shared even when a login change moves jobs to another account.
    const waiting = new Set<string>();
    for (const account of accounts.values()) {
      for (const [id, launch] of account.launches) {
        if (launch.checkout) waiting.add(launch.checkout);
        const { launchedAt, acceptedAt } = launch;
        const until = (acceptedAt ?? launchedAt) + OBSERVATION_MS;
        if (until > now) deadline = Math.min(deadline, until);
        if (acceptedAt === undefined) {
          if (until > now) occupied++;
          else if (launch.phase === "granted") continue;
          if (launch.phase === "stale") continue;
          starting.set(account, (starting.get(account) ?? 0) + 1);
        } else if (until <= now) {
          account.launches.delete(id);
          account.pressure = transition(account.pressure, now, { type: "success", launchedAt });
        }
      }
    }
    for (const [key, account] of accounts) {
      const { launches, pending } = account;
      for (const [id, { until }] of account.clearedWindows) {
        if (until > now) deadline = Math.min(deadline, until);
        else account.clearedWindows.delete(id);
      }
      for (const [model, { reset }] of account.modelResets) {
        if (reset > now) deadline = Math.min(deadline, reset);
        else {
          account.modelResets.delete(model);
          limit(account, now);
        }
      }
      const hold = account.quota;
      const blockedUntil = quotaDeadline(hold);
      if (hold !== undefined && blockedUntil > now) {
        const quota = quotaFromHold(hold, now);
        if (quota !== undefined) {
          for (const job of pending) {
            if (canWaitForQuota(quota, job.quotaWaitUntil)) continue;
            pending.delete(job);
            yield* Deferred.succeed(job.ready, {
              kind: "quota_exhausted",
              quota: { resetsAt: quota.resetsAt },
            });
          }
        }
        deadline = Math.min(deadline, blockedUntil);
        continue;
      }
      if (account.quota?.reset) {
        delete account.quota;
        account.pressure = transition(account.pressure, now, { type: "quota-opened" });
      }
      const quotaWaiting = new Set<Job>();
      for (const job of pending) {
        const quota = laterQuota(
          snapshotQuota(job.provider, account, job.model ?? null, now),
          quotaFromHold(activeModelHold(account, job.model, job.provider, now), now),
        );
        if (quota === undefined) continue;
        if (canWaitForQuota(quota, job.quotaWaitUntil)) {
          quotaWaiting.add(job);
          deadline = Math.min(deadline, quota.until);
          continue;
        }
        pending.delete(job);
        yield* Deferred.succeed(job.ready, {
          kind: "quota_exhausted",
          quota: { resetsAt: quota.resetsAt },
        });
      }
      const pressure = account.pressure;
      if (!pending.size) {
        if (!recentLaunches(account) && !account.modelResets.size) {
          const idleAt = pressure.phase === "healthy" ? now : pressure.blockedUntil + 5 * 60_000;
          if (idleAt > now) deadline = Math.min(deadline, idleAt);
          else {
            account.pressure = { phase: "healthy" };
            if (account.quota?.candidateUntil && account.quota.candidateUntil > now)
              deadline = Math.min(deadline, account.quota.candidateUntil);
            else if (!launches.size && !account.clearedWindows.size) accounts.delete(key);
          }
        }
        continue;
      }
      if (pressure.phase !== "healthy") {
        if (recentLaunches(account) >= pressure.limit) continue;
        // Space checkout grants too. A slow checkout can yield the next opening,
        // but a single opening shouldn't send a whole batch through the lease.
        let nextAt = pressure.nextAt;
        for (const launch of launches.values()) {
          if (launch.phase === "granted")
            nextAt = Math.max(nextAt, launch.launchedAt + Math.ceil(BACKOFF_MS / pressure.limit));
        }
        if (nextAt > now) {
          deadline = Math.min(deadline, nextAt);
          continue;
        }
      }
      const job = nextJob(account, waiting, quotaWaiting);
      if (!job) continue;
      const local = starting.get(account) ?? 0;
      if (occupied >= job.slot.capacity || local >= job.slot.capacity) continue;
      pending.delete(job);
      if (job.grantOrder === undefined) {
        job.grantOrder = ++sequence;
        // Move siblings behind the other parents. Keep that turn when accounts merge.
        for (const sibling of pending) {
          if (sibling.parent === job.parent) sibling.parentTurn = job.grantOrder;
        }
      }
      accounts.delete(key);
      accounts.set(key, account);
      occupied++;
      starting.set(account, local + 1);
      if (job.checkout) waiting.add(job.checkout);
      launches.set(job.attemptId, { launchedAt: now, phase: "granted", checkout: job.checkout });
      deadline = Math.min(deadline, now + OBSERVATION_MS);
      yield* Deferred.succeed(job.ready, { kind: "granted" });
    }
    if (deadline === Infinity) yield* Queue.take(wake);
    else
      yield* Queue.take(wake).pipe(
        Effect.timeoutOption(Math.min(86_400_000, Math.max(1, deadline - now))),
      );
  });
  yield* dispatch.pipe(Effect.forever, Effect.forkScoped);

  const resolveActiveQuotaLimit = Effect.fn("DelegateLaunches.resolveActiveQuotaLimit")(function* (
    instanceId: ProviderInstanceId,
    model: string | null = null,
    providerSnapshot?: ServerProvider,
  ): Effect.fn.Return<QuotaDeadline | undefined> {
    const now = yield* Clock.currentTimeMillis;
    const cached = providerSnapshot ?? (yield* cachedProvider(instanceId));
    const { key, provider } = yield* accountKey(instanceId, cached);
    const effectiveProvider = providerSnapshot ?? provider ?? cached;
    const scopedKey = launchKey(key, model ?? undefined);
    const account = accounts.get(scopedKey);
    yield* refreshHolds(account, effectiveProvider, now);
    let blocked = laterQuota(
      snapshotQuota(effectiveProvider, account, model, now),
      quotaFromHold(account?.quota, now),
    );
    if (model !== null && account) {
      blocked = laterQuota(
        blocked,
        quotaFromHold(activeModelHold(account, model, effectiveProvider, now), now),
      );
    } else if (effectiveProvider?.driver === "antigravity" && account) {
      const poolBlock = (pool: "gemini" | "3p"): QuotaDeadline | undefined => {
        const probeModel = pool === "gemini" ? "gemini-probe" : "claude-probe";
        const hold = account.modelResets.get(`antigravity:${pool}`);
        return laterQuota(
          snapshotQuota(effectiveProvider, account, probeModel, now),
          quotaFromHold(hold, now),
        );
      };
      const hasPool = (pool: "gemini" | "3p") =>
        effectiveProvider.models.length === 0 ||
        effectiveProvider.models.some(
          (entry) => antigravityModelPool(effectiveProvider, entry.slug) === pool,
        );
      const hasGemini = hasPool("gemini");
      const has3p = hasPool("3p");
      const gemini = hasGemini ? poolBlock("gemini") : undefined;
      const thirdParty = has3p ? poolBlock("3p") : undefined;
      const poolsBlocked =
        hasGemini && has3p
          ? gemini && thirdParty && (gemini.until <= thirdParty.until ? gemini : thirdParty)
          : (gemini ?? thirdParty);
      blocked = laterQuota(blocked, poolsBlocked);
    }
    return blocked;
  });

  return DelegateLaunches.of({
    activeQuotaLimit: Effect.fn("DelegateLaunches.activeQuotaLimit")(function* (
      instanceId: ProviderInstanceId,
      model: string | null = null,
      snapshot?: ServerProvider,
    ) {
      const quota = yield* resolveActiveQuotaLimit(instanceId, model, snapshot);
      return quota === undefined ? undefined : { resetsAt: quota.resetsAt };
    }),
    acquire: Effect.fn("DelegateLaunches.acquire")(
      function* (instanceId, parent, attemptId, slot, model, checkout, options) {
        const { key, provider } = yield* accountKey(instanceId, yield* cachedProvider(instanceId));
        const quotaWaitUntil = options?.waitOnQuota
          ? (yield* Clock.currentTimeMillis) + AUTO_RESUME_QUEUE_WAIT_MS
          : undefined;
        const quotaBlock = Effect.fnUntraced(function* (snapshot?: ServerProvider) {
          const blocked = yield* resolveActiveQuotaLimit(instanceId, model ?? null, snapshot);
          return blocked === undefined || canWaitForQuota(blocked, quotaWaitUntil)
            ? undefined
            : { resetsAt: blocked.resetsAt };
        });
        const blocked = yield* quotaBlock(provider);
        if (blocked !== undefined) {
          const outcome: DelegateLaunchOutcome = { kind: "quota_exhausted", quota: blocked };
          return {
            outcome,
            valid: Effect.succeed(false),
            retry: Effect.succeed(outcome),
          };
        }
        const ready = yield* Deferred.make<DelegateLaunchOutcome>();
        const job = yield* Effect.acquireRelease(
          Effect.sync(() => {
            movePending((id) => (id === instanceId ? key : undefined));
            const account = accountFor(launchKey(key, model));
            if (provider) updateLogin(account, provider);
            const queued: Job = {
              parent,
              arrival: ++sequence,
              parentTurn: sequence,
              instanceId,
              model,
              provider,
              quotaWaitUntil,
              account,
              attemptId,
              slot,
              ready,
              checkout,
            };
            account.pending.add(queued);
            return queued;
          }),
          (job) =>
            Effect.gen(function* () {
              const { account } = job;
              if (
                !account.pending.delete(job) &&
                account.launches.get(attemptId)?.acceptedAt === undefined
              ) {
                account.launches.delete(attemptId);
              }
              yield* signal;
            }),
        );
        const wait = Effect.gen(function* () {
          if (slot.setResendWaiting) yield* slot.setResendWaiting(true);
          yield* slot.release;
          yield* signal;
          const outcome = yield* Deferred.await(job.ready);
          if (slot.setResendWaiting) yield* slot.setResendWaiting(false);
          return outcome;
        });
        const outcome = yield* wait;
        const retry = Effect.gen(function* () {
          const current = yield* accountKey(
            instanceId,
            (yield* cachedProvider(instanceId)) ?? job.provider,
          );
          // Transfer the grant back into the queue without a gap for a younger sibling.
          job.account.launches.delete(attemptId);
          const blocked = yield* quotaBlock(current.provider);
          if (blocked !== undefined) {
            yield* signal;
            return { kind: "quota_exhausted", quota: blocked } as const;
          }
          movePending((id) => (id === instanceId ? current.key : undefined));
          job.account = accountFor(launchKey(current.key, model));
          job.provider = current.provider;
          job.ready = Deferred.makeUnsafe<DelegateLaunchOutcome>();
          job.account.pending.add(job);
          return yield* wait;
        });
        const valid = Effect.gen(function* () {
          const current = yield* accountKey(
            instanceId,
            (yield* cachedProvider(instanceId)) ?? job.provider,
          );
          const { account } = job;
          const key = launchKey(current.key, model);
          if (accounts.get(key) !== account) return false;
          const now = yield* Clock.currentTimeMillis;
          yield* refreshHolds(account, current.provider, now);
          const launch = account.launches.get(attemptId);
          if (
            !launch ||
            launch.phase === "stale" ||
            quotaDeadline(account.quota) > now ||
            activeModelHold(account, model, current.provider, now) !== undefined ||
            snapshotQuota(current.provider, account, model ?? null, now) !== undefined
          )
            return false;
          if (launch.phase === "starting") return true;
          const { pressure } = account;
          if (
            pressure.phase !== "healthy" &&
            (pressure.nextAt > now || recentLaunches(account) >= pressure.limit)
          )
            return false;
          // Checkout waits can outlast their worker reservation. When git releases
          // several waiters, charge capacity in lease order, even for older grants.
          let occupied = 0;
          let local = 0;
          for (const owner of accounts.values()) {
            for (const other of owner.launches.values()) {
              if (other.acceptedAt !== undefined || other.phase === "granted") continue;
              if (other.launchedAt + OBSERVATION_MS > now) occupied++;
              if (owner === account && other.phase === "starting") local++;
            }
          }
          if (occupied >= slot.capacity || local >= slot.capacity) return false;
          launch.launchedAt = now;
          launch.phase = "starting";
          launch.checkout = undefined;
          account.pressure = transition(pressure, now, { type: "launch" });
          yield* signal;
          return true;
        });
        return { outcome, valid, retry };
      },
    ),
    accepted: Effect.fn("DelegateLaunches.accepted")(function* (attemptId) {
      for (const account of accounts.values()) {
        const launch = account.launches.get(attemptId);
        if (!launch || launch.acceptedAt !== undefined) continue;
        if (launch.phase === "stale") account.launches.delete(attemptId);
        else launch.acceptedAt = yield* Clock.currentTimeMillis;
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
      const restoring = "resetAt" in item;
      const instance = restoring ? yield* instances.getInstance(instanceId) : undefined;
      // Claude can report a known account limit alongside an undated model limit.
      if (restoring && !item.resetAt && instance?.driverKind !== "claudeAgent") return;
      const isLiveUsageLimit =
        !restoring &&
        "failure" in item &&
        (item.failure.class === "usage_limit" ||
          (item.status === "failed" &&
            (context?.rateLimited === true ||
              item.failure.code === "429" ||
              item.failure.code === "rate_limit" ||
              item.failure.code === "provider.rate-limit")));
      const checkQuota =
        restoring ||
        reset > now ||
        modelCooldown?.accountResetAt === null ||
        (!modelCooldown && isLiveUsageLimit);
      const snapshots = providers ? yield* providers.getProviders : [];
      const { latest, sources } = yield* accountSnapshots(snapshots);
      const source = sources.get(instanceId) ?? (yield* accountKey(instanceId));
      const observedModel = restoring ? item.model : context?.model;
      const key = launchKey(source.key, observedModel);
      const current = latest.get(key);
      const account = accountFor(key);
      for (const report of current ?? []) updateLogin(account, report);
      const auth = account.login?.auth ?? source.provider?.auth;
      const retryLogin = !restoring && item.status === "running" ? auth : undefined;
      const sessionCurrent = context?.isUsageLoginCurrent?.(retryLogin);
      if (sessionCurrent === false) return yield* signal;
      // A running retry from a fresh session can precede its own alias's login report.
      if (
        !restoring &&
        !(sessionCurrent && retryLogin?.email && retryLogin.workspaceId) &&
        source.provider &&
        auth &&
        loginChanged(source.provider.auth, auth)
      )
        return yield* signal;
      if (!checkQuota && !modelCooldown) {
        limit(account, now, until);
        return yield* signal;
      }
      const driver =
        source.provider?.driver ?? (yield* instances.getInstance(instanceId))?.driverKind;
      if (isLiveUsageLimit && driver === "antigravity" && observedModel) {
        const pool = antigravityModelPool(source.provider, observedModel);
        if (pool !== undefined) {
          const poolReset = Date.parse(modelCooldown?.resetAt ?? "") || timing.reset;
          const inferred = poolReset <= now;
          const end = inferred ? now + DEFAULT_USAGE_LIMIT_COOLDOWN_MS : poolReset;
          const poolKey = `antigravity:${pool}`;
          const existing = account.modelResets.get(poolKey);
          if (
            end > now &&
            (existing === undefined ||
              (existing.inferred === true && !inferred) ||
              end > existing.reset)
          ) {
            account.modelResets.set(poolKey, {
              model: { antigravityPool: pool },
              reset: end,
              at,
              auth,
              ...(inferred ? { inferred: true } : {}),
            });
          }
          if (current) {
            reconcileHolds(account, current, now);
            discoverModelHolds(account, current, now, at);
          }
          return yield* signal;
        }
      }
      // Persisted failures identify an instance, not its current login. After a
      // restart only the current account's own exhausted windows can set a deadline.
      const awaitingProbe =
        restoring && (yield* instance?.snapshot.isAwaitingFirstCheck ?? Effect.succeed(false));
      const inferredAccountReset = isLiveUsageLimit && !modelCooldown && reset <= now;
      const hold: QuotaHold = {
        ...(restoring && { candidateUntil: reset }),
        ...(awaitingProbe && { probeUntil: Math.min(reset || Infinity, now + OBSERVATION_MS) }),
        auth: restoring ? undefined : auth,
        at,
        reset: restoring ? 0 : inferredAccountReset ? now + DEFAULT_USAGE_LIMIT_COOLDOWN_MS : reset,
        ...(inferredAccountReset ? { inferred: true } : {}),
      };
      if (modelCooldown) {
        const { model, resetAt, windowId } = modelCooldown;
        const parsed = resetAt ? Date.parse(resetAt) : 0;
        const inferredModelReset = isLiveUsageLimit && parsed <= now && reset <= now;
        const end = inferredModelReset ? now + DEFAULT_USAGE_LIMIT_COOLDOWN_MS : parsed;
        const id = windowId ?? model;
        const existing = account.modelResets.get(id);
        if (
          end > now &&
          (existing === undefined ||
            (existing.inferred === true && !inferredModelReset) ||
            end > existing.reset)
        ) {
          account.modelResets.set(id, {
            model: windowId ? { id } : model,
            reset: end,
            at,
            auth,
            ...(inferredModelReset ? { inferred: true } : {}),
          });
        }
      }
      if (current) {
        reconcileHolds(account, current, now);
        discoverModelHolds(account, current, now, at);
      }
      if (!checkQuota) return yield* signal;
      const quota = current ? reconcileQuota(hold, current, now) : hold;
      if (quota) {
        const previous = account.quota;
        if (
          !previous ||
          (previous.inferred === true && quota.inferred !== true && quota.reset > now) ||
          quota.reset > previous.reset
        )
          account.quota = quota;
        else if (!previous.reset && !quota.reset) {
          account.quota = {
            ...(previous.at > quota.at ? previous : quota),
            ...(restoring &&
              previous.candidateUntil !== undefined && {
                candidateUntil: Math.max(previous.candidateUntil, reset),
              }),
            probeUntil: Math.max(previous.probeUntil ?? 0, quota.probeUntil ?? 0),
          };
        }
      }
      if (!restoring || quota?.reset) limit(account, now, until);
      else if (quota) account.pressure = transition(account.pressure, now, { type: "probe" });
      yield* signal;
    }),
    finish: Effect.fn("DelegateLaunches.finish")(function* (attemptId, succeeded, context) {
      const now = yield* Clock.currentTimeMillis;
      let cleared = false;
      for (const account of accounts.values()) {
        const launch = account.launches.get(attemptId);
        if (!launch) continue;
        account.launches.delete(attemptId);
        if (succeeded && launch.phase !== "stale")
          account.pressure = transition(account.pressure, now, {
            type: "success",
            launchedAt: launch.launchedAt,
          });
        cleared = true;
        break;
      }
      if (succeeded && context?.instanceId !== undefined) {
        const cached = yield* cachedProvider(context.instanceId);
        const { key, provider } = yield* accountKey(context.instanceId, cached);
        const scopedKey = launchKey(key, context.model);
        const turnStartedAt = context.startedAt ?? now;
        const { model } = context;
        const usageLimits = provider?.usageLimits;
        if (provider && usageLimits && model !== undefined) {
          const pool =
            provider.driver === "antigravity" ? antigravityModelPool(provider, model) : undefined;
          const windows = usageLimits.windows.map((window) => {
            const windowPool =
              provider.driver === "antigravity" ? antigravityWindowPool(window.id) : undefined;
            return windowCheckedAt(provider, window) < turnStartedAt &&
              windowDeadline(provider, window) > now &&
              (windowPool === undefined || windowPool === pool)
              ? window
              : { ...window, usedPercent: 0 };
          });
          const snapshot = { ...provider, usageLimits: { ...usageLimits, windows } };
          for (
            let window = exhaustedUsageWindow(snapshot, now, model);
            window !== undefined;
            window = exhaustedUsageWindow(snapshot, now, model)
          ) {
            const account = accountFor(scopedKey);
            updateLogin(account, provider);
            const previous = account.clearedWindows.get(window.id);
            account.clearedWindows.set(window.id, {
              startedAt: Math.max(turnStartedAt, previous?.startedAt ?? 0),
              until: Math.max(windowDeadline(provider, window), previous?.until ?? 0),
            });
            windows[windows.indexOf(window)] = { ...window, usedPercent: 0 };
            cleared = true;
          }
        }
        const account = accounts.get(scopedKey);
        if (account !== undefined) {
          const clearsHold = (hold: QuotaHold) => hold.at < turnStartedAt;
          if (account.quota !== undefined && clearsHold(account.quota)) {
            delete account.quota;
            account.pressure = transition(account.pressure, now, { type: "quota-opened" });
            cleared = true;
          }
          if (context.model !== undefined) {
            for (const [holdKey, hold] of account.modelResets) {
              if (matchesHoldModel(hold.model, context.model, provider) && clearsHold(hold)) {
                account.modelResets.delete(holdKey);
                cleared = true;
              }
            }
          }
        }
      }
      if (cleared) yield* signal;
    }),
  });
});

export const layer = Layer.effect(DelegateLaunches, make);
