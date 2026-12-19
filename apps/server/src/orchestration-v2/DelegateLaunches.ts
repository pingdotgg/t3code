import type {
  OrchestrationV2TurnItem,
  ProviderDriverKind,
  ProviderInstanceId,
  RunAttemptId,
  ServerProvider,
  ServerProviderUsageWindow,
  ThreadId,
  UsageLimitSourceAccount,
  UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import {
  type UsageReport,
  usageProbeTime,
  usageReports,
  workspaceUsage,
} from "@t3tools/provider-core/server/usageLimits";
import {
  exhaustedUsageWindow,
  hubRoutes,
  planUsageWindows,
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
import * as Stream from "effect/Stream";
import type * as Scope from "effect/Scope";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import type { EffectOutboxError } from "./EffectOutbox.ts";

// A provider accepts a turn before it sends the first retry. Count recent launches
// beyond that receipt, but never hold a permit for the lifetime of a waiting parent.
const OBSERVATION_MS = 30_000;
const MAX_RECOVERY_WINDOW = 24;
const BACKOFF_MS = 2_000;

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

interface Job {
  readonly checkout: string | undefined;
  readonly instanceId: ProviderInstanceId;
  readonly model: string | undefined;
  account: Account;
  readonly attemptId: RunAttemptId;
  readonly slot: LaunchSlot;
  readonly parent: ThreadId;
  readonly arrival: number;
  parentTurn: number;
  grantOrder?: number;
  ready: Deferred.Deferred<void>;
}
interface QuotaHold {
  readonly model?: string | Pick<ServerProviderUsageWindow, "id" | "modelIds">;
  readonly hubModel?: string;
  readonly confirmedAt?: number;
  readonly probeUntil?: number;
  readonly candidateUntil?: number;
  readonly auth: ServerProvider["auth"] | undefined;
  readonly at: number;
  readonly reset: number;
}

function quotaDeadline(hold: QuotaHold | undefined) {
  return Math.max(hold?.probeUntil ?? 0, hold?.reset ?? 0);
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
      provider.driver === "opencode" &&
      usageLimits.credentialFingerprint?.startsWith("workspace:");
    if (!workspace && !usageLimits.windows.length) continue;
    const confirmed =
      !provider.partial &&
      (!usageLimits.unavailable || (workspace && usageLimits.unavailable.reason === "unsupported"));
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
      ...(hold.hubModel !== undefined && { hubModel: hold.hubModel }),
      ...(hold.confirmedAt !== undefined && { confirmedAt: hold.confirmedAt }),
    };
  }
  return next;
}

interface Account {
  login?: { auth: ServerProvider["auth"]; at: number };
  quota?: QuotaHold;
  pressure: Pressure;
  readonly modelResets: Map<string, QuotaHold>;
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

function holdMatchesModel(id: string, hold: QuotaHold, model: string | undefined): boolean {
  if (!model) return false;
  if (id === model) return true;
  if (typeof hold.model === "string") return hold.model === model;
  if (typeof hold.model === "object") {
    return hold.model.modelIds?.includes(model) ?? windowLimitsModel(hold.model, model);
  }
  return false;
}

function quotaMatchesModel(hold: QuotaHold, model: string | undefined): boolean {
  const scope = hold.model ?? hold.hubModel;
  if (scope === undefined) return true;
  if (!model) return false;
  if (typeof scope === "string") return scope === model;
  return scope.modelIds?.includes(model) ?? windowLimitsModel(scope, model);
}

function modelBlocked({ modelResets }: Account, model: string | undefined) {
  if (!model || !modelResets.size) return false;
  for (const [id, hold] of modelResets) {
    if (holdMatchesModel(id, hold, model)) return true;
  }
  return false;
}

function hubAccountWindows(
  account: UsageLimitSourceAccount,
): ReadonlyArray<ServerProviderUsageWindow> {
  const windows = planUsageWindows(account.driver, account.usageLimits.windows);
  const hasClaudePlanWindows =
    account.driver === "claudeAgent" &&
    windows.some(
      (window) =>
        window.id === "five_hour" ||
        window.id === "seven_day" ||
        window.id.startsWith("seven_day_"),
    );
  return hasClaudePlanWindows ? windows.filter((window) => window.id !== "monthly_spend") : windows;
}

function windowMatchesHoldObject(
  window: ServerProviderUsageWindow,
  target: Pick<ServerProviderUsageWindow, "id" | "modelIds">,
): boolean {
  if (window.id === target.id) return true;
  if (!target.modelIds?.length) return false;
  if (window.modelIds !== undefined) {
    return target.modelIds.some((modelId) => window.modelIds!.includes(modelId));
  }
  return (
    !windowLimitsModel(window, null) &&
    target.modelIds.some((modelId) => windowLimitsModel(window, modelId))
  );
}

function reconcileHubRoute(
  hold: QuotaHold,
  routed: ReadonlyArray<UsageLimitSourceAccount>,
  target: string | Pick<ServerProviderUsageWindow, "id" | "modelIds"> | null,
  now: number,
):
  | { readonly status: "open" }
  | { readonly status: "blocked"; readonly earliestReset: number; readonly checkedAt: number }
  | { readonly status: "unknown" } {
  if (routed.length === 0) return { status: "unknown" };
  let allFresh = true;
  let earliestReset: number | undefined;
  let latestCheckedAt = hold.at;
  for (const account of routed) {
    if (account.usageLimits.unavailable || account.usageLimits.windows.length === 0) {
      allFresh = false;
      continue;
    }
    const checked = Date.parse(account.usageLimits.checkedAt);
    if (!Number.isFinite(checked) || checked <= hold.at) {
      allFresh = false;
      continue;
    }
    const windows = hubAccountWindows(account);
    if (windows.length === 0) {
      allFresh = false;
      continue;
    }
    let relevant: ReadonlyArray<ServerProviderUsageWindow>;
    if (target !== null && typeof target === "object") {
      const matched = windows.filter((window) => windowMatchesHoldObject(window, target));
      if (matched.length === 0) {
        allFresh = false;
        continue;
      }
      relevant = windows.filter(
        (window) =>
          windowMatchesHoldObject(window, target) ||
          (!window.modelIds && !window.providerIds && windowLimitsModel(window, null)),
      );
    } else {
      const model = target;
      relevant = windows.filter(
        (window) =>
          windowLimitsModel(window, model) &&
          (model === null
            ? !window.modelIds && !window.providerIds
            : (window.modelIds === undefined || window.modelIds.includes(model)) &&
              (window.providerIds === undefined ||
                window.providerIds.includes(model.split("/")[0] ?? ""))),
      );
      if (relevant.length === 0) {
        allFresh = false;
        continue;
      }
    }
    const spent = relevant.filter(
      (window) =>
        window.usedPercent >= 100 &&
        (!window.resetsAt ||
          !Number.isFinite(Date.parse(window.resetsAt)) ||
          Date.parse(window.resetsAt) > now),
    );
    if (spent.length === 0) return { status: "open" };
    const resets = spent.map((window) => Date.parse(window.resetsAt ?? ""));
    if (!resets.every(Number.isFinite)) {
      allFresh = false;
      continue;
    }
    const recoversAt = Math.max(...resets);
    if (recoversAt <= now) return { status: "open" };
    if (checked > latestCheckedAt) latestCheckedAt = checked;
    earliestReset = earliestReset === undefined ? recoversAt : Math.min(earliestReset, recoversAt);
  }
  return allFresh && earliestReset !== undefined && earliestReset > now
    ? { status: "blocked", earliestReset, checkedAt: latestCheckedAt }
    : { status: "unknown" };
}

function reconcileHubHold(
  hold: QuotaHold,
  sources: ReadonlyArray<UsageLimitSourceSnapshot>,
  driver: ProviderDriverKind,
  endpoint: string,
  now: number,
): QuotaHold | undefined {
  const matching = sources.filter(
    (source) =>
      source.kind === "cliproxy" && (source.endpoint === endpoint || source.origin === endpoint),
  );
  if (matching.length === 0) return hold;
  const distinctEndpoints = new Set(matching.map((source) => source.endpoint ?? source.origin));
  if (distinctEndpoints.size > 1) return hold;
  const accounts = matching.flatMap((source) => source.accounts);
  const outcomes: Array<ReturnType<typeof reconcileHubRoute>> = [];
  if (typeof hold.model === "object") {
    const target = hold.model;
    if (target.modelIds?.length) {
      for (const modelId of target.modelIds) {
        outcomes.push(
          reconcileHubRoute(
            hold,
            accounts.filter(hubRoutes(matching, driver, modelId)),
            target,
            now,
          ),
        );
      }
    } else {
      const affectedModels = new Set<string>();
      const servingDrivers = new Set<ProviderDriverKind>();
      for (const account of accounts) {
        if (!account.models) continue;
        for (const candidate of account.models) {
          if (windowLimitsModel(target, candidate)) {
            affectedModels.add(candidate);
            servingDrivers.add(account.driver);
          }
        }
      }
      if (affectedModels.size === 0) {
        outcomes.push(
          reconcileHubRoute(hold, accounts.filter(hubRoutes(matching, driver, null)), target, now),
        );
      } else {
        for (const modelId of affectedModels) {
          outcomes.push(
            reconcileHubRoute(
              hold,
              accounts.filter(hubRoutes(matching, driver, modelId)),
              target,
              now,
            ),
          );
        }
        const unlisted = accounts.filter(
          (account) =>
            !account.models && (servingDrivers.has(account.driver) || account.driver === driver),
        );
        if (unlisted.length > 0) {
          outcomes.push(reconcileHubRoute(hold, unlisted, target, now));
        }
      }
    }
  } else {
    const model = hold.model ?? hold.hubModel ?? null;
    outcomes.push(
      reconcileHubRoute(hold, accounts.filter(hubRoutes(matching, driver, model)), model, now),
    );
  }
  if (outcomes.length === 0) return hold;
  if (outcomes.every((outcome) => outcome.status === "open")) return undefined;
  const pending = outcomes.filter((outcome) => outcome.status !== "open");
  if (pending.every((outcome) => outcome.status === "blocked")) {
    const nextReset = Math.max(...pending.map((outcome) => outcome.earliestReset));
    if (nextReset > now) {
      if (
        nextReset === hold.reset &&
        hold.candidateUntil === undefined &&
        hold.probeUntil === undefined
      ) {
        return hold;
      }
      const confirmedAt =
        nextReset !== hold.reset
          ? Math.max(hold.confirmedAt ?? hold.at, ...pending.map((outcome) => outcome.checkedAt))
          : hold.confirmedAt;
      return {
        at: hold.at,
        auth: hold.auth,
        reset: nextReset,
        ...(hold.model !== undefined ? { model: hold.model } : {}),
        ...(hold.hubModel !== undefined ? { hubModel: hold.hubModel } : {}),
        ...(confirmedAt !== undefined ? { confirmedAt } : {}),
      };
    }
  }
  return hold;
}

function nextJob(account: Account, waiting: ReadonlySet<string>) {
  // Siblings can inherit different rotation positions when two login queues merge.
  const heads = new Map<ThreadId, Job>();
  let retry: Job | undefined;
  for (const job of account.pending) {
    if (job.checkout && waiting.has(job.checkout)) continue;
    if (modelBlocked(account, job.model)) continue;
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
    readonly quotaBlocks: Effect.Effect<readonly [ProviderInstanceId, string | null][]>;
    readonly acquire: (
      instanceId: ProviderInstanceId,
      parent: ThreadId,
      attemptId: RunAttemptId,
      slot: LaunchSlot,
      model?: string,
      checkout?: string,
    ) => Effect.Effect<
      { valid: Effect.Effect<boolean>; retry: Effect.Effect<void, EffectOutboxError> },
      EffectOutboxError,
      Scope.Scope
    >;
    readonly accepted: (attemptId: RunAttemptId) => Effect.Effect<void>;
    readonly observe: (
      instanceId: ProviderInstanceId,
      item: LimitSignal,
      context?: {
        readonly timedRetries: Map<string, number>;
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
      target?: {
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
  const usageLimitSources = Option.getOrUndefined(
    yield* Effect.serviceOption(UsageLimitSources.UsageLimitSources),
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

  const reconcileModels = (
    account: Account,
    reports: readonly UsageReport[],
    now: number,
    since: number,
  ) => {
    const { modelResets } = account;
    for (const [key, hold] of modelResets) {
      since = Math.min(since, hold.at);
      const next = reconcileQuota(hold, reports, now);
      if (next) modelResets.set(key, next);
      else {
        modelResets.delete(key);
        if (account.pending.size) limit(account, now);
      }
    }
    // Startup has the failed instance and deadline but no reliable model.
    // Recover the actual scope from the current login's named allowances.
    for (const provider of reports) {
      const { usageLimits } = provider;
      if (!usageLimits) continue;
      for (const window of usageLimits.windows) {
        if (window.usedPercent < 100 || modelResets.has(window.id)) continue;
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
          reports,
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
          for (const [key, reports] of latest) {
            const account = accounts.get(key);
            if (!account) continue;
            for (const report of reports) updateLogin(account, report);
            const hold = account.quota;
            reconcileModels(account, reports, now, hold?.at ?? Infinity);
            if (!hold) continue;
            const quota = reconcileQuota(hold, reports, now);
            if (quota === hold) continue;
            if (quota) {
              account.quota = quota;
              if (quota.reset && account.pressure.phase !== "recovering") limit(account, now);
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

  const reconcileAccountWithHub = (
    account: Account,
    sources: ReadonlyArray<UsageLimitSourceSnapshot>,
    driver: ProviderDriverKind,
    endpoint: string,
    now: number,
  ) => {
    let changed = false;
    for (const [id, hold] of account.modelResets) {
      const next = reconcileHubHold(hold, sources, driver, endpoint, now);
      if (next === hold) continue;
      changed = true;
      if (next) account.modelResets.set(id, next);
      else {
        account.modelResets.delete(id);
        if (account.pending.size) limit(account, now);
      }
    }
    if (account.quota) {
      const next = reconcileHubHold(account.quota, sources, driver, endpoint, now);
      if (next !== account.quota) {
        changed = true;
        if (next) {
          account.quota = next;
          if (next.reset && account.pressure.phase !== "recovering") limit(account, now);
        } else {
          delete account.quota;
          account.pressure = transition(account.pressure, now, { type: "quota-opened" });
        }
      }
    }
    return changed;
  };

  const reconcileHubSnapshots = Effect.fn("DelegateLaunches.reconcileHubSnapshots")(function* (
    sources: ReadonlyArray<UsageLimitSourceSnapshot>,
  ) {
    if (!accounts.size || sources.length === 0) return;
    const now = yield* Clock.currentTimeMillis;
    let changed = false;
    for (const { instanceId, driverKind, snapshot } of yield* instances.listInstances) {
      const provider = yield* snapshot.getSnapshot;
      const endpoint = provider.auth.endpoint;
      if (!endpoint) continue;
      const { key: baseKey } = yield* accountKey(instanceId, provider);
      for (const [accountMapKey, account] of accounts) {
        if (accountMapKey !== baseKey && !accountMapKey.startsWith(`${baseKey}\0`)) continue;
        if (reconcileAccountWithHub(account, sources, driverKind, endpoint, now)) {
          changed = true;
        }
      }
    }
    if (changed) yield* signal;
  });

  if (usageLimitSources)
    yield* usageLimitSources.streamChanges.pipe(
      Stream.runForEach(reconcileHubSnapshots),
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
      for (const [model, { reset }] of account.modelResets) {
        if (reset > now) deadline = Math.min(deadline, reset);
        else {
          account.modelResets.delete(model);
          limit(account, now);
        }
      }
      const blockedUntil = quotaDeadline(account.quota);
      if (blockedUntil > now) {
        deadline = Math.min(deadline, blockedUntil);
        continue;
      }
      if (account.quota?.reset) {
        delete account.quota;
        account.pressure = transition(account.pressure, now, { type: "quota-opened" });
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
            else if (!launches.size) accounts.delete(key);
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
      const job = nextJob(account, waiting);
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
    quotaBlocks: Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const blocked: [ProviderInstanceId, string | null][] = [];
      for (const { instanceId, driverKind, snapshot } of yield* instances.listInstances) {
        const { key } = yield* accountKey(instanceId);
        const account = accounts.get(key);
        if (driverKind !== "opencode") {
          if (quotaDeadline(account?.quota) > now) {
            blocked.push([instanceId, null]);
            continue;
          }
          if (!account?.modelResets.size) continue;
        }
        // A delegate's run keeps the model name its parent typed, which can be an alias.
        for (const { slug, aliases = [] } of (yield* snapshot.getSnapshot).models)
          for (const model of [slug, ...aliases]) {
            const pool = accounts.get(launchKey(key, model));
            if (pool && (quotaDeadline(pool.quota) > now || modelBlocked(pool, model)))
              blocked.push([instanceId, model]);
          }
      }
      return blocked;
    }),
    acquire: Effect.fn("DelegateLaunches.acquire")(
      function* (instanceId, parent, attemptId, slot, model, checkout) {
        const ready = yield* Deferred.make<void>();
        const { key, provider } = yield* accountKey(instanceId);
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
          yield* Deferred.await(job.ready);
          if (slot.setResendWaiting) yield* slot.setResendWaiting(false);
        });
        yield* wait;
        const retry = Effect.gen(function* () {
          const current = yield* accountKey(instanceId);
          // Transfer the grant back into the queue without a gap for a younger sibling.
          job.account.launches.delete(attemptId);
          movePending((id) => (id === instanceId ? current.key : undefined));
          job.account = accountFor(launchKey(current.key, model));
          job.ready = Deferred.makeUnsafe<void>();
          job.account.pending.add(job);
          yield* wait;
        });
        const valid = Effect.gen(function* () {
          const current = yield* accountKey(instanceId);
          const { account } = job;
          if (accounts.get(launchKey(current.key, model)) !== account) return false;
          if (current.provider) updateLogin(account, current.provider);
          const launch = account.launches.get(attemptId);
          if (
            !launch ||
            launch.phase === "stale" ||
            account.quota?.reset ||
            modelBlocked(account, model)
          )
            return false;
          if (launch.phase === "starting") return true;
          const now = yield* Clock.currentTimeMillis;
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
        return { valid, retry };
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
      const checkQuota =
        restoring ||
        reset > now ||
        modelCooldown?.accountResetAt === null ||
        (!modelCooldown && "failure" in item && item.failure.class === "usage_limit");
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
      const hubProvider =
        source.provider ??
        (usageLimitSources || restoring
          ? yield* (instance ? Effect.succeed(instance) : instances.getInstance(instanceId)).pipe(
              Effect.flatMap((entry) => (entry ? entry.snapshot.getSnapshot : Effect.undefined)),
            )
          : undefined);
      const endpoint = hubProvider?.auth.endpoint;
      // Persisted failures identify an instance, not its current login. After a
      // restart only the current account's own exhausted windows can set a deadline.
      const awaitingProbe =
        restoring && (yield* instance?.snapshot.isAwaitingFirstCheck ?? Effect.succeed(false));
      const hold: QuotaHold = {
        ...(restoring && { candidateUntil: reset }),
        ...(awaitingProbe && { probeUntil: Math.min(reset || Infinity, now + OBSERVATION_MS) }),
        ...(endpoint && !modelCooldown && observedModel ? { hubModel: observedModel } : {}),
        auth: restoring ? undefined : auth,
        at,
        reset: restoring ? 0 : reset,
      };
      if (modelCooldown?.resetAt) {
        const { model, resetAt, windowId } = modelCooldown;
        const end = Date.parse(resetAt);
        const id = windowId ?? model;
        const existing = account.modelResets.get(id);
        if (end > Math.max(now, existing?.reset ?? 0)) {
          account.modelResets.set(id, {
            model: windowId ? { id } : model,
            ...(endpoint && windowId && model ? { hubModel: model } : {}),
            reset: end,
            at,
            auth,
          });
        } else if (existing && end > now && at > existing.at) {
          account.modelResets.set(id, { ...existing, at });
        }
      }
      if (current) reconcileModels(account, current, now, at);
      if (checkQuota) {
        const quota = current ? reconcileQuota(hold, current, now) : hold;
        if (quota) {
          const previous = account.quota;
          if (!previous || quota.reset > previous.reset) account.quota = quota;
          else if (
            previous.reset &&
            quota.at > previous.at &&
            (quota.reset > 0 ||
              modelCooldown?.accountResetAt === null ||
              (!modelCooldown && "failure" in item && item.failure.class === "usage_limit")) &&
            (quota.hubModel === undefined ||
              previous.hubModel === undefined ||
              quota.hubModel === previous.hubModel)
          ) {
            account.quota = { ...previous, at: quota.at };
          } else if (!previous.reset && !quota.reset) {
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
      }
      if (
        usageLimitSources &&
        endpoint &&
        hubProvider &&
        (account.quota || account.modelResets.size > 0)
      ) {
        const hubSources = yield* usageLimitSources.current;
        if (hubSources.length > 0) {
          reconcileAccountWithHub(account, hubSources, hubProvider.driver, endpoint, now);
        }
      }
      if (!checkQuota) return yield* signal;
      if (!restoring || account.quota?.reset) limit(account, now, until);
      else if (account.quota)
        account.pressure = transition(account.pressure, now, { type: "probe" });
      yield* signal;
    }),
    finish: Effect.fn("DelegateLaunches.finish")(function* (attemptId, succeeded, target) {
      let changed = false;
      let now: number | undefined;
      for (const account of accounts.values()) {
        const launch = account.launches.get(attemptId);
        if (!launch) continue;
        account.launches.delete(attemptId);
        if (succeeded && launch.phase !== "stale") {
          now ??= yield* Clock.currentTimeMillis;
          account.pressure = transition(account.pressure, now, {
            type: "success",
            launchedAt: launch.launchedAt,
          });
        }
        changed = true;
        break;
      }
      if (!succeeded || !target || accounts.size === 0) {
        if (changed) yield* signal;
        return;
      }
      const { key, provider } = yield* accountKey(target.instanceId);
      const account = accounts.get(launchKey(key, target.model));
      if (account) {
        const endpoint =
          provider?.auth.endpoint ??
          (yield* instances
            .getInstance(target.instanceId)
            .pipe(
              Effect.flatMap((entry) => (entry ? entry.snapshot.getSnapshot : Effect.undefined)),
            ))?.auth.endpoint;
        const hasEndpoint = endpoint !== undefined;
        if (
          account.quota &&
          quotaMatchesModel(account.quota, target.model) &&
          (target.startedAt === undefined ||
            target.startedAt > Math.max(account.quota.at, account.quota.confirmedAt ?? 0))
        ) {
          now ??= yield* Clock.currentTimeMillis;
          delete account.quota;
          account.pressure = transition(account.pressure, now, { type: "quota-opened" });
          changed = true;
        }
        if (target.model) {
          for (const [id, hold] of account.modelResets) {
            const clears =
              typeof hold.model === "object" && (hasEndpoint || hold.hubModel !== undefined)
                ? hold.model.modelIds?.length === 1 && hold.model.modelIds[0] === target.model
                : holdMatchesModel(id, hold, target.model);
            if (
              clears &&
              (target.startedAt === undefined ||
                target.startedAt > Math.max(hold.at, hold.confirmedAt ?? 0))
            ) {
              account.modelResets.delete(id);
              if (account.pending.size) {
                now ??= yield* Clock.currentTimeMillis;
                limit(account, now);
              }
              changed = true;
            }
          }
        }
      }
      if (changed) yield* signal;
    }),
  });
});

export const layer = Layer.effect(DelegateLaunches, make);
