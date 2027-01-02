import type { RunAttemptId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import {
  type UsageReport,
  usageCredentialKeys,
  usageProbeTime,
  usageReports,
  workspaceUsage,
} from "@t3tools/provider-core/server/usageLimits";
import {
  antigravityModelPool,
  exhaustedUsageWindow,
  resolveModelAlias,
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
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import type { EffectOutboxError } from "./EffectOutbox.ts";

// A provider accepts a turn before it sends the first retry. Count recent launches
// beyond that receipt, but never hold a permit for the lifetime of a waiting parent.
const OBSERVATION_MS = 30_000;
const MAX_RECOVERY_WINDOW = 24;
const BACKOFF_MS = 2_000;
// A short reset can wait with the other retries. Longer waits belong to the
// usage-limit recovery worker, where the user can see and cancel the resume.
const MAX_QUOTA_WAIT_MS = 5 * 60_000;
const UNDATED_QUOTA_COOLDOWN_MS = 5 * 60_000;
// Quota can return early, and idle accounts report no usage. Each read can start a CLI.
const RECHECK_AFTER_MS = 5 * 60_000;
const CONTRADICTED_RECHECK_AFTER_MS = 60_000;
const RECHECK_WAIT_MS = 10_000;

class DelegateQuotaExceeded extends Schema.TaggedError<DelegateQuotaExceeded>()(
  "DelegateQuotaExceeded",
  { resetAt: Schema.String },
) {}

export interface DelegateQuotaBlock {
  readonly reportedOnly?: true;
  readonly resetAt: string;
  /** The launch queue holds a start until this reset. A longer block is refused. */
  readonly queues: boolean;
}

// A backstop for a provider that never answers. Adapters bound their own requests and report a
// better error, so this must outlast the slowest healthy start: Claude's five-minute boot plus
// its MCP registration.
const DELEGATED_START_DEADLINE = "10 minutes";

export class DelegatedTurnStartTimeout extends Schema.TaggedError<DelegatedTurnStartTimeout>()(
  "DelegatedTurnStartTimeout",
  {},
) {
  override get message() {
    return `The provider did not start the delegated turn within ${DELEGATED_START_DEADLINE}.`;
  }
}

export const boundDelegatedTurnStart = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.timeoutOrElse({
      duration: DELEGATED_START_DEADLINE,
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
  readonly cwd?: Effect.Effect<string | null>;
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
  readonly waitUntil: number;
  parentTurn: number;
  grantOrder?: number;
  ready: Deferred.Deferred<number | undefined>;
}
interface QuotaHold {
  readonly model?: string | Pick<ServerProviderUsageWindow, "id" | "modelIds">;
  readonly confirmed?: boolean;
  readonly source?:
    | {
        instanceId: ProviderInstanceId;
        model: string;
        driver: ServerProvider["driver"] | undefined;
      }
    | undefined;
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
    const scoped =
      model === undefined
        ? []
        : usageLimits.windows.filter((candidate) =>
            typeof model === "string"
              ? !windowLimitsModel(candidate, null) && windowLimitsModel(candidate, model)
              : candidate.id === model.id,
          );
    // A pool can have a healthy session window beside its spent weekly one.
    const window =
      model === undefined
        ? exhaustedUsageWindow(provider, now, null)
        : (exhaustedUsageWindow(
            { ...provider, usageLimits: { ...usageLimits, windows: scoped } },
            now,
          ) ?? scoped[0]);
    // A workspace lists its Go plan and all budgets. A gateway needs an explicit refill.
    if (model !== undefined && !window && !workspace) continue;
    if (confirmed) confirmedAt = Date.parse(usageLimits.checkedAt);
    const reset = Date.parse(window?.resetsAt ?? "");
    if (!window || window.overageAllowed || window.usedPercent < 100 || reset <= now) {
      if (confirmed) next = undefined;
      continue;
    }
    if (!Number.isFinite(reset) || (!confirmed && reset <= (next?.reset ?? 0))) continue;
    next = {
      confirmed: confirmed || next?.confirmed === true,
      ...(hold.source && { source: hold.source }),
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

function modelHolds({ modelResets }: Account, model: string | undefined) {
  if (!model || !modelResets.size) return [];
  return modelResets
    .entries()
    .filter(
      ([id, { model: window, source }]) =>
        id === model ||
        (typeof window === "object" &&
          (window.modelIds?.includes(model) ?? windowLimitsModel(window, model))) ||
        (typeof window === "string" &&
          source?.driver === "antigravity" &&
          antigravityModelPool(window) !== undefined &&
          antigravityModelPool(window) === antigravityModelPool(model)),
    )
    .map(([, hold]) => hold)
    .toArray();
}

function modelReset(account: Account, model: string | undefined) {
  return Math.max(0, ...modelHolds(account, model).map((hold) => hold.reset));
}

function nextJob(account: Account, waiting: ReadonlySet<string>) {
  // Siblings can inherit different rotation positions when two login queues merge.
  const heads = new Map<ThreadId, Job>();
  let retry: Job | undefined;
  for (const job of account.pending) {
    if (job.checkout && waiting.has(job.checkout)) continue;
    if (modelReset(account, job.model)) continue;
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
    /**
     * The limits the launch queue holds, for any of the instance's models. A usage report alone
     * proves nothing: extra usage or credits can carry a spent window. `cwd` is read only while
     * the driver holds a limit; without one, an instance whose folders can use other credentials
     * reports none. Undefined when nothing is held, so callers can skip their models.
     */
    readonly quotaFor: (
      provider: ServerProvider,
      cwd: Effect.Effect<string | undefined>,
      recheckModel?: string,
    ) => Effect.Effect<((model?: string) => DelegateQuotaBlock | undefined) | undefined>;
    readonly acquire: (
      instanceId: ProviderInstanceId,
      parent: ThreadId,
      attemptId: RunAttemptId,
      slot: LaunchSlot,
      model?: string,
      checkout?: string,
    ) => Effect.Effect<
      {
        valid: Effect.Effect<boolean>;
        retry: Effect.Effect<void, EffectOutboxError | DelegateQuotaExceeded>;
      },
      EffectOutboxError | DelegateQuotaExceeded,
      Scope.Scope
    >;
    readonly accepted: (attemptId: RunAttemptId) => Effect.Effect<void>;
    readonly observe: (
      instanceId: ProviderInstanceId,
      item: LimitSignal,
      context?: {
        readonly timedRetries: Map<string, number>;
        readonly cwd?: string | null;
        readonly isUsageReportCurrent?:
          | ((workspaceKey?: string) => Effect.Effect<boolean>)
          | undefined;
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
      success?: {
        instanceId: ProviderInstanceId;
        model: string;
        startedAt: DateTime.Utc;
        isUsageLoginCurrent: (auth?: ServerProvider["auth"]) => boolean;
      },
    ) => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/DelegateLaunches") {}

const make = Effect.gen(function* () {
  const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const providers = Option.getOrUndefined(
    yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry),
  );
  const hubs = Option.getOrUndefined(
    yield* Effect.serviceOption(UsageLimitSources.UsageLimitSources),
  );
  const accounts = new Map<string, Account>();
  const knownAccounts = new WeakMap<
    ProviderInstance,
    { key: string; credential: string | undefined }
  >();
  const wake = yield* Queue.sliding<void>(1);
  const signal = Queue.offer(wake, undefined).pipe(Effect.asVoid);
  const accountKey = Effect.fn("DelegateLaunches.accountKey")(function* (
    id: ProviderInstanceId,
    cached?: ServerProvider,
    cwd?: Effect.Effect<string | null>,
  ) {
    const instance = yield* instances.getInstance(id);
    const binding = instance?.auth?.credentialBinding;
    const individual = `instance:\0${id}`;
    if (instance?.driverKind === "opencode") return { key: `opencode:\0${id}`, provider: cached };
    if (!instance || !binding) return { key: individual, provider: cached };
    const prefix = `binding:\0${instance.driverKind}\0${binding.owner}\0`;
    if (cwd && instance.usageLimitKeyForCwd) {
      const directory = yield* cwd;
      const workspace = directory ? yield* instance.usageLimitKeyForCwd(directory) : undefined;
      // A workspace credential has no instance-wide login or usage snapshot.
      if (workspace)
        return {
          key: prefix + workspace.key,
          workspaceKey: workspace.key,
          provider: workspace.usageLimits
            ? {
                ...(yield* instance.snapshot.getSnapshot),
                auth: { status: "unknown" as const },
                usageLimits: workspace.usageLimits,
              }
            : undefined,
        };
    }
    const limitKey = yield* instance.usageLimitKey ?? Effect.undefined;
    const shared = prefix + (limitKey?.key ?? binding.key);
    if (binding.owner === "t3")
      return { key: shared, provider: cached ?? (yield* instance.snapshot.getSnapshot) };
    // The driver can confirm a new login before registry enrichment finishes.
    const provider = yield* instance.snapshot.getSnapshot;
    const credential = limitKey?.isCredential ? limitKey.key : undefined;
    // Settings can switch before a new probe. Never bind the previous reading to this login.
    if (usageCredentialKeys.get(provider.auth) !== credential) {
      return {
        key: shared,
        provider: { ...provider, auth: { status: "unknown" as const }, usageLimits: undefined },
      };
    }
    const last = knownAccounts.get(instance);
    const known = last?.credential === credential ? last?.key : undefined;
    let { auth } = provider;
    // A failed probe omits the auth type. Keep the last known override for
    // this instance so a missing API key classification cannot bypass a retry.
    if (auth.status === "unknown" && !auth.type && !auth.endpoint) {
      if (known) return { key: known, provider };
      if (last && last.credential !== credential) return { key: shared, provider };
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
      (auth.status === "unknown" ||
        auth.email ||
        auth.workspaceId ||
        auth.profileId ||
        (limitKey?.isCredential && auth.type !== "cloudProvider"))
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
    knownAccounts.set(instance, { key, credential });
    return { key, provider };
  });
  // Antigravity's saved default hides which pool it draws from. Other names show it.
  const meteredModel = Effect.fnUntraced(function* (
    id: ProviderInstanceId,
    model: string | undefined,
  ) {
    if (!model || antigravityModelPool(model) !== undefined) return model;
    const instance = yield* instances.getInstance(id);
    return instance?.driverKind === "antigravity"
      ? resolveModelAlias(yield* instance.snapshot.getSnapshot, model)
      : model;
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
  const movePending = Effect.fn("DelegateLaunches.movePending")(function* (
    bindingFor: (id: ProviderInstanceId) => string | undefined,
  ) {
    const pending = accounts
      .values()
      .flatMap((account) => account.pending.values())
      .toArray();
    for (const job of pending) {
      const binding = bindingFor(job.instanceId);
      if (!binding) continue;
      const { account, instanceId, slot } = job;
      // Relative settings can change independently in each queued checkout.
      const key = (yield* instances.getInstance(instanceId))?.usageLimitKeyForCwd
        ? (yield* accountKey(instanceId, undefined, slot.cwd)).key
        : binding;
      const next = launchKey(key, job.model);
      // The wait may have ended while we read the workspace settings.
      if (accounts.get(next) === account || !account.pending.delete(job)) continue;
      job.account = accountFor(next);
      job.account.pending.add(job);
    }
  });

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
        if (window.overageAllowed || window.usedPercent < 100 || modelResets.has(window.id))
          continue;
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

  const reconcileAccount = (account: Account, reports: readonly UsageReport[], now: number) => {
    for (const report of reports) updateLogin(account, report);
    const hold = account.quota;
    reconcileModels(account, reports, now, hold?.at ?? Infinity);
    if (!hold) return;
    const quota = reconcileQuota(hold, reports, now);
    if (quota === hold) return;
    if (quota) {
      account.quota = quota;
      if (quota.reset && account.pressure.phase !== "recovering") limit(account, now);
    } else {
      delete account.quota;
      account.pressure = transition(account.pressure, now, { type: "quota-opened" });
    }
  };

  const refreshWorkspaceQuota = Effect.fn("DelegateLaunches.refreshWorkspaceQuota")(function* (
    scope: Effect.Success<ReturnType<typeof accountKey>>,
  ) {
    const account = "workspaceKey" in scope ? accounts.get(scope.key) : undefined;
    if (account && scope.provider) {
      reconcileAccount(account, usageReports(scope.provider), yield* Clock.currentTimeMillis);
      yield* signal;
    }
  });

  // A credit redemption or new sign-in can release a quota hold early. The
  // provider's retry delay remains independent of its quota window.
  const reconcile = Effect.fnUntraced(function* (snapshots: readonly ServerProvider[]) {
    if (!accounts.size) return;
    const now = yield* Clock.currentTimeMillis;
    const { sources, latest } = yield* accountSnapshots(snapshots);
    yield* movePending((id) => sources.get(id)?.key);
    for (const [key, reports] of latest) {
      const account = accounts.get(key);
      if (account) reconcileAccount(account, reports, now);
    }
    yield* signal;
  });
  if (providers)
    yield* providers.streamChanges.pipe(Stream.runForEach(reconcile), Effect.forkScoped);

  const scope = yield* Effect.scope;
  const rechecks = new Map<string, { at: number; done: Deferred.Deferred<void> }>();
  // Before refusing a start on an old hold, read the account's usage once for every start
  // that arrives meanwhile. True when a read may have lifted the hold.
  const recheck = Effect.fn("DelegateLaunches.recheck")(function* (
    key: string,
    model: string | undefined,
  ) {
    if (!providers) return false;
    const pool = launchKey(key, model);
    const { sources, latest } = yield* accountSnapshots(yield* providers.getProviders);
    const now = yield* Clock.currentTimeMillis;
    const account = accounts.get(pool);
    if (!account) return true;
    const last = rechecks.get(pool);
    if (last && !Deferred.isDoneUnsafe(last.done)) {
      yield* Deferred.await(last.done).pipe(Effect.timeoutOption(RECHECK_WAIT_MS));
      return true;
    }
    const holds = [account.quota, ...modelHolds(account, model)].filter(
      (hold): hold is QuotaHold => hold !== undefined && hold.reset > now,
    );
    if (!holds.length) return true;
    const reports = latest.get(pool) ?? [];
    const readable = reports.find(
      ({ usageLimits }) =>
        usageLimits &&
        (usageLimits.windows.length > 0 || usageLimits.unavailable?.reason === "probeFailed"),
    );
    if (!readable) return false;
    const readAt = Math.max(
      last?.at ?? -Infinity,
      ...holds.map((hold) => hold.at),
      ...reports.map((report) =>
        report.partial ? -Infinity : Date.parse(report.usageLimits?.checkedAt ?? "") || -Infinity,
      ),
    );
    // A streamed refill cannot lift a hold by itself, so confirm it sooner.
    const shown = sources.get(readable.instanceId)?.provider;
    const contradicted =
      shown !== undefined &&
      reports.some((report) => report.partial) &&
      holds.some(
        (hold) =>
          hold.confirmed === true &&
          reconcileQuota({ ...hold, at: -Infinity }, [shown], now) === undefined,
      );
    if (now - readAt < (contradicted ? CONTRADICTED_RECHECK_AFTER_MS : RECHECK_AFTER_MS))
      return false;
    const done = Deferred.makeUnsafe<void>();
    // A slow read outlives this start's wait, so the next start still gets its answer.
    yield* Effect.uninterruptible(
      Effect.suspend(() => {
        for (const [id, { at }] of rechecks) if (now - at > RECHECK_AFTER_MS) rechecks.delete(id);
        rechecks.set(pool, { at: now, done });
        return providers
          .refreshUsageLimits(readable.instanceId)
          .pipe(
            Effect.andThen(Effect.flatMap(providers.getProviders, reconcile)),
            Effect.ignoreCause({ log: true }),
            Effect.interruptible,
            Effect.ensuring(Deferred.succeed(done, undefined)),
            Effect.forkIn(scope),
          );
      }),
    );
    yield* Deferred.await(done).pipe(Effect.timeoutOption(RECHECK_WAIT_MS));
    return true;
  });

  // A hub can serve the same model from a different account before the reported reset.
  if (hubs)
    yield* hubs.streamChanges.pipe(
      Stream.runForEach((sources) =>
        Effect.gen(function* () {
          if (!accounts.size || !sources.length) return;
          const now = yield* Clock.currentTimeMillis;
          for (const account of accounts.values()) {
            for (const [id, hold] of account.modelResets) {
              const endpoint = hold.auth?.endpoint;
              const driver = hold.source?.driver;
              if (!endpoint || !driver || typeof hold.model !== "string" || hold.confirmed)
                continue;
              const routed = sources.filter((source) => source.origin === endpoint);
              if (!UsageLimitSources.hubRouteOpen(routed, driver, hold.model, hold.at, now))
                continue;
              account.modelResets.delete(id);
              limit(account, now);
              yield* signal;
            }
          }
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
      for (const [model, { reset }] of account.modelResets) {
        if (reset > now) deadline = Math.min(deadline, reset);
        else {
          account.modelResets.delete(model);
          limit(account, now);
        }
      }
      const blockedUntil = quotaDeadline(account.quota);
      if (account.quota?.reset || account.modelResets.size) {
        for (const job of pending) {
          const reset = Math.max(account.quota?.reset ?? 0, modelReset(account, job.model));
          if (reset > now && reset > job.waitUntil) {
            pending.delete(job);
            yield* Deferred.succeed(job.ready, reset);
          }
        }
      }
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
      if (!accounts.size) return [];
      const now = yield* Clock.currentTimeMillis;
      // Reserve scarce workers only for jobs that would actually park.
      const parks = (reset: number) => reset > now && reset <= now + MAX_QUOTA_WAIT_MS;
      const blocked: [ProviderInstanceId, string | null][] = [];
      for (const instance of yield* instances.listInstances) {
        if (instance.usageLimitKeyForCwd) continue;
        const { instanceId, driverKind, snapshot } = instance;
        const { key } = yield* accountKey(instanceId);
        const account = accounts.get(key);
        if (driverKind !== "opencode") {
          if (parks(quotaDeadline(account?.quota))) {
            blocked.push([instanceId, null]);
            continue;
          }
          if (!account?.modelResets.size) continue;
        }
        // A delegate's run keeps the model name its parent typed, which can be an alias.
        for (const { slug, aliases = [] } of (yield* snapshot.getSnapshot).models)
          for (const model of [slug, ...aliases]) {
            const metered = driverKind === "antigravity" ? slug : model;
            const pool = accounts.get(launchKey(key, metered));
            if (pool && parks(Math.max(quotaDeadline(pool.quota), modelReset(pool, metered))))
              blocked.push([instanceId, model]);
          }
      }
      return blocked;
    }),
    quotaFor: Effect.fn("DelegateLaunches.quotaFor")(function* (snapshot, cwd, recheckModel) {
      const { instanceId, driver } = snapshot;
      let now = yield* Clock.currentTimeMillis;
      const prefixes = [
        `binding:\0${driver}\0`,
        `instance:\0${instanceId}`,
        `opencode:\0${instanceId}`,
      ];
      const held = accounts
        .entries()
        .some(
          ([key, account]) =>
            ((account.quota?.reset ?? 0) > now || account.modelResets.size > 0) &&
            prefixes.some((prefix) => key.startsWith(prefix)),
        );
      const weeklyReset = (provider: ServerProvider | undefined) => {
        if (
          recheckModel === undefined ||
          !provider?.usageLimits ||
          provider.usageLimits.unavailable ||
          !(Date.parse(provider.usageLimits.checkedAt) > now - RECHECK_AFTER_MS)
        )
          return;
        const window = exhaustedUsageWindow(provider, now, recheckModel);
        if (window?.kind === "weekly" && window.resetsAt && Date.parse(window.resetsAt) > now)
          return window.resetsAt;
      };
      if (!held && !weeklyReset(snapshot)) return undefined;
      const instance = yield* instances.getInstance(instanceId);
      const directory = instance?.usageLimitKeyForCwd ? yield* cwd : undefined;
      if (instance?.usageLimitKeyForCwd && directory === undefined) return undefined;
      const lookup = accountKey(
        instanceId,
        snapshot,
        directory === undefined ? undefined : Effect.succeed(directory),
      ).pipe(Effect.tap(refreshWorkspaceQuota));
      let accountScope = yield* lookup;
      const metered = (requested?: string) =>
        requested !== undefined && driver === "antigravity"
          ? resolveModelAlias(snapshot, requested)
          : requested;
      const quota = (requested?: string) => {
        const model = metered(requested);
        const account = accounts.get(launchKey(accountScope.key, model));
        if (account === undefined) return;
        const reset = Math.max(account.quota?.reset ?? 0, modelReset(account, model));
        if (reset <= now) return;
        return {
          resetAt: DateTime.formatIso(DateTime.makeUnsafe(reset)),
          queues: reset <= now + MAX_QUOTA_WAIT_MS,
        };
      };
      if (
        recheckModel !== undefined &&
        quota(recheckModel)?.queues === false &&
        (yield* recheck(accountScope.key, metered(recheckModel)))
      ) {
        accountScope = yield* lookup;
        now = yield* Clock.currentTimeMillis;
        return quota;
      }
      const resetAt = weeklyReset(accountScope.provider);
      if (!resetAt) return quota;
      return (model) =>
        quota(model) ??
        (model === recheckModel
          ? { resetAt, queues: false, reportedOnly: true as const }
          : undefined);
    }),
    acquire: Effect.fn("DelegateLaunches.acquire")(
      function* (instanceId, parent, attemptId, slot, requestedModel, checkout) {
        const model = yield* meteredModel(instanceId, requestedModel);
        const ready = yield* Deferred.make<number | undefined>();
        const waitUntil = (yield* Clock.currentTimeMillis) + MAX_QUOTA_WAIT_MS;
        const lookup = accountKey(instanceId, undefined, slot.cwd).pipe(
          Effect.tap(refreshWorkspaceQuota),
        );
        const { key, provider } = yield* lookup;
        yield* movePending((id) => (id === instanceId ? key : undefined));
        const job = yield* Effect.acquireRelease(
          Effect.sync(() => {
            const account = accountFor(launchKey(key, model));
            if (provider) updateLogin(account, provider);
            const queued: Job = {
              parent,
              arrival: ++sequence,
              waitUntil,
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
          let reset = yield* Deferred.await(job.ready);
          if (reset !== undefined && (yield* recheck((yield* lookup).key, model))) {
            const { key } = yield* lookup;
            job.account = accountFor(launchKey(key, model));
            job.ready = Deferred.makeUnsafe<number | undefined>();
            job.account.pending.add(job);
            yield* signal;
            reset = yield* Deferred.await(job.ready);
          }
          if (slot.setResendWaiting) yield* slot.setResendWaiting(false);
          if (reset !== undefined)
            return yield* new DelegateQuotaExceeded({
              resetAt: DateTime.formatIso(DateTime.makeUnsafe(reset)),
            });
        });
        yield* wait;
        const retry = Effect.gen(function* () {
          const current = yield* lookup;
          yield* movePending((id) => (id === instanceId ? current.key : undefined));
          // Transfer the grant back into the queue without a gap for a younger sibling.
          job.account.launches.delete(attemptId);
          job.account = accountFor(launchKey(current.key, model));
          job.ready = Deferred.makeUnsafe<number | undefined>();
          job.account.pending.add(job);
          yield* wait;
        });
        const valid = Effect.gen(function* () {
          const current = yield* lookup;
          const { account } = job;
          if (accounts.get(launchKey(current.key, model)) !== account) return false;
          if (current.provider) updateLogin(account, current.provider);
          const launch = account.launches.get(attemptId);
          if (
            !launch ||
            launch.phase === "stale" ||
            account.quota?.reset ||
            modelReset(account, model)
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
      const reportedReset = modelCooldown
        ? Date.parse(modelCooldown.accountResetAt ?? "") || 0
        : timing.reset;
      const now = yield* Clock.currentTimeMillis;
      const restoring = "resetAt" in item;
      const refused = !restoring && item.failure.class === "usage_limit";
      const fallbackReset = at + UNDATED_QUOTA_COOLDOWN_MS;
      const reset =
        refused && !modelCooldown && (!Number.isFinite(reportedReset) || reportedReset === 0)
          ? fallbackReset
          : reportedReset;
      const instance = restoring ? yield* instances.getInstance(instanceId) : undefined;
      // Claude can report a known account limit alongside an undated model limit.
      if (restoring && !item.resetAt && instance?.driverKind !== "claudeAgent") return;
      const checkQuota =
        restoring ||
        reset > now ||
        modelCooldown?.accountResetAt === null ||
        (!modelCooldown && refused);
      const snapshots = providers ? yield* providers.getProviders : [];
      const { latest, sources } = yield* accountSnapshots(snapshots);
      const source =
        context?.cwd && context.isUsageReportCurrent
          ? yield* accountKey(instanceId, undefined, Effect.succeed(context.cwd))
          : (sources.get(instanceId) ?? (yield* accountKey(instanceId)));
      if (
        context?.isUsageReportCurrent &&
        !(yield* context.isUsageReportCurrent(
          "workspaceKey" in source ? source.workspaceKey : undefined,
        ))
      )
        return;
      const model = yield* meteredModel(instanceId, restoring ? item.model : context?.model);
      const key = launchKey(source.key, model);
      const current =
        "workspaceKey" in source && source.provider
          ? [...(latest.get(key) ?? []), ...usageReports(source.provider)]
          : latest.get(key);
      const account = accountFor(key);
      for (const report of current ?? []) updateLogin(account, report);
      const auth: ServerProvider["auth"] | undefined = account.login?.auth ?? source.provider?.auth;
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
      // Persisted failures identify an instance, not its current login. After a
      // restart only the current account's own exhausted windows can set a deadline.
      const awaitingProbe =
        restoring && (yield* instance?.snapshot.isAwaitingFirstCheck ?? Effect.succeed(false));
      const hold: QuotaHold = {
        ...(restoring && { candidateUntil: reset }),
        ...(model && { source: { instanceId, model, driver: source.provider?.driver } }),
        ...(awaitingProbe && { probeUntil: Math.min(reset || Infinity, now + OBSERVATION_MS) }),
        auth: restoring ? undefined : auth,
        at,
        reset: restoring ? 0 : reset,
      };
      const recordModel = (id: string, next: QuotaHold) => {
        const previous = account.modelResets.get(id);
        if (next.reset <= now) return;
        account.modelResets.set(
          id,
          previous
            ? {
                ...(previous.reset > next.reset ? previous : next),
                at: Math.max(previous.at, next.at),
                confirmed: previous.confirmed === true || next.confirmed === true,
              }
            : next,
        );
      };
      if (modelCooldown) {
        const { model, resetAt, windowId } = modelCooldown;
        const dated = Date.parse(resetAt ?? "");
        const end = Number.isFinite(dated) ? dated : refused && reset <= now ? fallbackReset : 0;
        const id = windowId ?? model;
        recordModel(id, {
          model: windowId ? { id } : model,
          reset: end,
          at,
          auth,
          source: hold.source,
        });
      }
      if (current) reconcileModels(account, current, now, at);
      if (!checkQuota) return yield* signal;
      // A refusal spends one Antigravity pool. The other pool's models keep running.
      const pooled =
        !restoring &&
        !modelCooldown &&
        model !== undefined &&
        source.provider?.driver === "antigravity" &&
        antigravityModelPool(model) !== undefined;
      const scopedHold = pooled ? { ...hold, model } : hold;
      const quota = current ? reconcileQuota(scopedHold, current, now) : scopedHold;
      // A gateway refusal identifies one route. Other models can use different upstreams.
      if (pooled && quota?.reset) {
        recordModel(model, quota);
      } else if (
        quota?.reset &&
        model &&
        auth?.endpoint &&
        !quota.confirmed &&
        !modelCooldown &&
        !restoring
      ) {
        recordModel(model, { ...quota, model });
      } else if (quota) {
        if (!quota.reset && model && auth?.endpoint && !modelCooldown && !restoring) {
          const route = account.modelResets.get(model);
          if (route?.model === model && quota.at > route.at)
            account.modelResets.set(model, { ...route, at: quota.at });
        }
        const previous = account.quota;
        if (!previous) account.quota = quota;
        else if (previous.reset || quota.reset) {
          // A later refusal can round the reset down or omit it. Keep the longest hold
          // but require a successful attempt newer than both observations.
          const longest =
            quota.reset > previous.reset ||
            (quota.reset === previous.reset && quota.at > previous.at)
              ? quota
              : previous;
          account.quota = {
            ...longest,
            // A success on one model cannot disprove another model's refusal.
            source: !previous.reset
              ? quota.source
              : previous.source?.instanceId === quota.source?.instanceId &&
                  previous.source?.model === quota.source?.model
                ? previous.source
                : undefined,
            at: Math.max(previous.at, quota.at),
            confirmed: previous.confirmed === true || quota.confirmed === true,
          };
        } else {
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
    finish: Effect.fn("DelegateLaunches.finish")(function* (attemptId, succeeded, success) {
      // Foreground turns have no grant. A successful request on the same login
      // and model can disprove an old Codex limit even if usage probes failed.
      if (succeeded && success && accounts.size) {
        const { key } = yield* accountKey(success.instanceId);
        const account = accounts.get(launchKey(key, success.model));
        const route = account?.modelResets.get(success.model);
        if (
          account &&
          route?.auth?.endpoint &&
          !route.confirmed &&
          typeof route.model === "string" &&
          DateTime.toEpochMillis(success.startedAt) > route.at &&
          success.isUsageLoginCurrent() &&
          success.isUsageLoginCurrent(route.auth)
        ) {
          account.modelResets.delete(success.model);
          limit(account, yield* Clock.currentTimeMillis);
          yield* signal;
        }
        const hold = account?.quota;
        if (
          account &&
          hold?.reset &&
          !hold.confirmed &&
          hold.source?.instanceId === success.instanceId &&
          hold.source.model === success.model &&
          DateTime.toEpochMillis(success.startedAt) > hold.at &&
          success.isUsageLoginCurrent() &&
          success.isUsageLoginCurrent(hold.auth)
        ) {
          delete account.quota;
          account.pressure = transition(account.pressure, yield* Clock.currentTimeMillis, {
            type: "quota-opened",
          });
          yield* signal;
        }
      }
      for (const account of accounts.values()) {
        const launch = account.launches.get(attemptId);
        if (!launch) continue;
        account.launches.delete(attemptId);
        if (succeeded && launch.phase !== "stale")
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
