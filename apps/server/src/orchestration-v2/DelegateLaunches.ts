import type { RunAttemptId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2LaunchRefusalReason,
  type OrchestrationV2LaunchRefusal,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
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
import { exhaustedUsageWindow, windowLimitsModel } from "@t3tools/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import type * as Scope from "effect/Scope";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";

// A provider accepts a turn before it sends the first retry. Count recent launches
// beyond that receipt, but never hold a permit for the lifetime of a waiting parent.
const OBSERVATION_MS = 30_000;
const MAX_RECOVERY_WINDOW = 24;
const BACKOFF_MS = 2_000;
// Spacing starts after a rate limit is part of starting. Anything longer is a queue the
// requester cannot see, so the launch is refused with its reason instead.
const MAX_PACING_MS = 2 * BACKOFF_MS;
// Accepted work waits out a short quota reset. Longer waits belong to the usage-limit recovery
// worker, where the user can see and cancel the resume.
const MAX_QUOTA_WAIT_MS = 5 * 60_000;
// A refill or another sign-in can end a quota wait before its reset.
const QUOTA_RECHECK_MS = 30_000;
// Pacing alone is bounded by time. This bounds a sign-in that changes again on every check.
const MAX_ADMISSIONS = 5;
/** Agents that may start at once on one account, or within the observation window on any. */
export const MAX_STARTING_DELEGATES = 19;
/** Agents that may be starting at all, so hung boots on several accounts stay bounded. */
export const MAX_HELD_STARTS = 63;

/** T3 knows this launch cannot start now, so it was not sent to its provider. */
export class DelegateLaunchRefusedError extends Schema.TaggedError<DelegateLaunchRefusedError>()(
  "DelegateLaunchRefusedError",
  {
    instanceId: ProviderInstanceId,
    model: Schema.optional(Schema.String),
    reason: OrchestrationV2LaunchRefusalReason,
    /** Only a time T3 knows; absent when nothing says when the block ends. */
    retryAt: Schema.optional(Schema.String),
  },
) {
  get refusal(): OrchestrationV2LaunchRefusal {
    return {
      reason: this.reason,
      ...(this.retryAt === undefined ? {} : { retryAt: this.retryAt }),
    };
  }

  override get message(): string {
    const { instanceId, retryAt } = this;
    switch (this.reason) {
      case "usage_limit":
        return `The agent was not started: ${instanceId} has reached its usage limit, which resets at ${retryAt}.`;
      case "model_usage_limit":
        return `The agent was not started: ${instanceId} has reached its usage limit for ${this.model}, which resets at ${retryAt}.`;
      case "provider_rate_limit":
        return `The agent was not started: ${instanceId} is rate limiting requests until ${retryAt}.`;
      case "capacity":
        return retryAt === undefined
          ? "The agent was not started: too many agents are starting at once. Try again when one of them is running."
          : `The agent was not started: ${instanceId} was recently rate limited, so agents start a few at a time. The next one can start at ${retryAt}.`;
      case "account_changed":
        return `The agent was not started: the account ${instanceId} uses kept changing while the agent was starting. Check its sign-in, then try again.`;
    }
  }
}

type Pressure =
  | { readonly phase: "healthy" }
  | {
      readonly phase: "recovering";
      readonly limit: number;
      readonly nextAt: number;
      readonly blockedUntil: number;
      readonly reducedAt: number;
      /** When a paced launch last opened its provider. */
      readonly openedAt: number;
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

/** The time between launches while an account recovers from a rate limit. */
const spacing = (limit: number) => Math.ceil(BACKOFF_MS / limit);

function transition(
  state: Pressure,
  now: number,
  event:
    | { type: "limited"; until: number; recent: number }
    | { type: "quota-opened" }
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
      openedAt: state.phase === "healthy" ? -Infinity : state.openedAt,
      blockedUntil: until,
      nextAt: Math.max(until, state.phase === "healthy" ? 0 : state.nextAt),
    };
  }
  if (state.phase === "healthy") return state;
  if (event.type === "quota-opened")
    return { ...state, blockedUntil: Math.max(now, state.blockedUntil) };
  if (event.launchedAt < state.blockedUntil) return state;
  return state.limit >= MAX_RECOVERY_WINDOW - 1
    ? { phase: "healthy" }
    : { ...state, limit: state.limit + 1 };
}

export interface LaunchRequest {
  /** The thread the agent runs in. It has one start at a time, so it names the start. */
  readonly threadId: ThreadId;
  readonly instanceId: ProviderInstanceId;
  readonly model?: string | undefined;
  /** Where it runs, when known: a checkout can use a credential of its own. */
  readonly cwd?: Effect.Effect<string | null | undefined> | undefined;
  /** Work that was already accepted waits for a block to end, unless a quota resets much later. */
  readonly newLaunch: boolean;
  /** Told when accepted work begins and stops waiting. */
  readonly onWaiting?: ((waiting: boolean) => Effect.Effect<void>) | undefined;
}

/** An agent on its way to its provider: from the accepted request, through worktree setup and boot. */
interface Start {
  account: string;
  readonly since: number;
  /** Requests and executions using it. Without any, its run says whether it is still starting. */
  holds: number;
  /** The paced opening its request was given, until its execution uses it. */
  opensAt?: number | undefined;
}

/** The sign-in a provider was started with, to compare with the current one if it fails later. */
export interface StartedSignIn {
  readonly binding: string | undefined;
  readonly auth: ServerProvider["auth"] | undefined;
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
    account.pressure = { phase: "healthy" };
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
  readonly launches: Map<
    RunAttemptId,
    {
      readonly threadId: ThreadId;
      launchedAt: number;
      acceptedAt?: number;
      phase: "granted" | "starting" | "stale";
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

function modelReset({ modelResets }: Account, model: string | undefined) {
  if (!model || !modelResets.size) return 0;
  let reset = modelResets.get(model)?.reset ?? 0;
  for (const { model: window, reset: end } of modelResets.values()) {
    if (
      typeof window === "object" &&
      (window.modelIds?.includes(model) ?? windowLimitsModel(window, model))
    )
      reset = Math.max(reset, end);
  }
  return reset;
}

/** When the allowances that the latest usage check shows as spent reset, or 0. */
function checkedResets(
  provider: ServerProvider | undefined,
  model: string | undefined,
  now: number,
) {
  const resets = { account: 0, model: 0 };
  const resetOf = (report: UsageReport, scope: string | null) =>
    Date.parse(exhaustedUsageWindow(report, now, scope)?.resetsAt ?? "") || 0;
  for (const report of provider ? usageReports(provider) : []) {
    resets.account = Math.max(resets.account, resetOf(report, null));
    if (model) resets.model = Math.max(resets.model, resetOf(report, model));
  }
  return resets;
}

export class DelegateLaunches extends Context.Service<
  DelegateLaunches,
  {
    /**
     * Takes a place for a launch before anything is created for it, or fails with the reason.
     * Once the scope closes the place lasts as long as the thread has a run that is starting.
     */
    readonly reserve: (
      request: LaunchRequest,
    ) => Effect.Effect<void, DelegateLaunchRefusedError, Scope.Scope>;
    /**
     * Admits an execution or fails with the reason, using its reserved place if it has one.
     * A new launch never waits for a block to end.
     */
    readonly acquire: (
      attemptId: RunAttemptId,
      request: LaunchRequest,
    ) => Effect.Effect<
      {
        /** Whether the admission still holds, read just before the provider opens. */
        valid: Effect.Effect<boolean>;
        retry: Effect.Effect<void, DelegateLaunchRefusedError>;
      },
      DelegateLaunchRefusedError,
      Scope.Scope
    >;
    readonly accepted: (attemptId: RunAttemptId) => Effect.Effect<void>;
    /** Read just before a provider opens. `observe` drops its limits once another account signs in. */
    readonly signIn: (
      instanceId: ProviderInstanceId,
      model?: string,
    ) => Effect.Effect<StartedSignIn>;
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
        /** What the failed work started with, for a session that cannot tell whose limit it met. */
        readonly startedSignIn?: StartedSignIn | undefined;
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
  const sql = yield* SqlClient.SqlClient;
  const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const providers = Option.getOrUndefined(
    yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry),
  );
  const hubs = Option.getOrUndefined(
    yield* Effect.serviceOption(UsageLimitSources.UsageLimitSources),
  );
  const accounts = new Map<string, Account>();
  const starts = new Map<ThreadId, Start>();
  const knownAccounts = new WeakMap<
    ProviderInstance,
    { key: string; credential: string | undefined }
  >();
  const accountKey = Effect.fn("DelegateLaunches.accountKey")(function* (
    id: ProviderInstanceId,
    cached?: ServerProvider,
    cwd?: Effect.Effect<string | null | undefined>,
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
    // First discovery can move this instance between API key and subscription accounts, and a
    // probe can leave out what told them apart. A confirmed other login shares no limits.
    if (previous && !(previous.login && loginChanged(previous.login.auth, auth))) {
      const account = accountFor(key);
      if (previous.login) account.login ??= previous.login;
      for (const [id, hold] of previous.modelResets)
        if (hold.reset > (account.modelResets.get(id)?.reset ?? 0))
          account.modelResets.set(id, hold);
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
  const bindingOf = Effect.fnUntraced(function* (id: ProviderInstanceId) {
    const instance = yield* instances.getInstance(id);
    const binding = instance?.auth?.credentialBinding;
    return binding && `${binding.owner}\0${binding.key}`;
  });
  const accountFor = (key: string) => {
    const existing = accounts.get(key);
    if (existing) return existing;
    const account: Account = {
      pressure: { phase: "healthy" },
      modelResets: new Map(),
      launches: new Map(),
    };
    accounts.set(key, account);
    return account;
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
      else modelResets.delete(key);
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

  // A credit redemption or new sign-in can release a quota hold early. The
  // provider's retry delay remains independent of its quota window.
  if (providers)
    yield* providers.streamChanges.pipe(
      Stream.runForEach((snapshots) =>
        Effect.gen(function* () {
          if (!accounts.size) return;
          const now = yield* Clock.currentTimeMillis;
          const { latest } = yield* accountSnapshots(snapshots);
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
        }),
      ),
      Effect.forkScoped,
    );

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
            }
          }
        }),
      ),
      Effect.forkScoped,
    );

  // Applies what time alone has changed. Runs before each decision, so nothing has to wake up.
  const refresh = (now: number) => {
    for (const [key, account] of accounts) {
      const { launches, modelResets } = account;
      for (const [id, { launchedAt, acceptedAt }] of launches) {
        if (acceptedAt === undefined || acceptedAt + OBSERVATION_MS > now) continue;
        launches.delete(id);
        account.pressure = transition(account.pressure, now, { type: "success", launchedAt });
      }
      for (const [model, { reset }] of modelResets) {
        if (reset > now) continue;
        modelResets.delete(model);
        limit(account, now);
      }
      if (account.quota?.reset && account.quota.reset <= now) {
        delete account.quota;
        account.pressure = transition(account.pressure, now, { type: "quota-opened" });
      }
      if (recentLaunches(account) || modelResets.size || account.quota?.reset) continue;
      if (account.pressure.phase !== "healthy" && account.pressure.blockedUntil + 5 * 60_000 > now)
        continue;
      account.pressure = { phase: "healthy" };
      if (!launches.size && !((account.quota?.candidateUntil ?? 0) > now)) accounts.delete(key);
    }
  };

  // A start that ended without reaching its provider, such as one cancelled during worktree
  // setup, gives its place back here. Its run is the record, so nothing has to report the end.
  const dropEndedStarts = Effect.fn("DelegateLaunches.dropEndedStarts")(
    function* () {
      const idle = [...starts].filter(([, start]) => start.holds === 0);
      if (idle.length === 0) return;
      const rows = yield* sql<{ readonly thread_id: string }>`
        SELECT DISTINCT thread_id FROM orchestration_v2_projection_runs
        WHERE thread_id IN ${sql.in(idle.map(([threadId]) => threadId))}
          AND status IN ('preparing', 'starting')
      `;
      const starting = new Set(rows.map((row) => row.thread_id));
      for (const [threadId, start] of idle) {
        if (!starting.has(threadId) && start.holds === 0 && starts.get(threadId) === start)
          starts.delete(threadId);
      }
    },
    Effect.catchCause((cause) => Effect.logWarning("delegate-launches.starts-read-failed", cause)),
  );

  /** Whether there is no room on the account for this thread's start, not counting its own place. */
  const startsAreFull = (threadId: ThreadId, account: string, now: number) => {
    // A slow boot stops counting against other accounts after the observation window, but still
    // counts against its own until its provider accepts it.
    let held = 0;
    let recent = 0;
    let own = 0;
    for (const [id, start] of starts) {
      if (id === threadId) continue;
      held++;
      if (start.since + OBSERVATION_MS > now) recent++;
      if (start.account === account) own++;
    }
    return (
      held >= MAX_HELD_STARTS || recent >= MAX_STARTING_DELEGATES || own >= MAX_STARTING_DELEGATES
    );
  };

  const refuse = (
    { instanceId, model }: LaunchRequest,
    reason: OrchestrationV2LaunchRefusalReason,
    retryAt?: number,
  ) =>
    new DelegateLaunchRefusedError({
      instanceId,
      ...(model === undefined ? {} : { model }),
      reason,
      ...(retryAt === undefined
        ? {}
        : { retryAt: DateTime.formatIso(DateTime.makeUnsafe(retryAt)) }),
    });

  /** Decides one launch and takes its place in the same step, so no other launch can take it too. */
  const admit = Effect.fn("DelegateLaunches.admit")(function* (
    request: LaunchRequest,
    held: { start?: Start; readonly quotaWaitUntil: number },
    paced: number,
    attemptId?: RunAttemptId,
  ) {
    const { threadId, instanceId, model, cwd, newLaunch } = request;
    if (newLaunch) yield* dropEndedStarts();
    const listed =
      newLaunch && providers
        ? (yield* providers.getProviders).find((entry) => entry.instanceId === instanceId)
        : undefined;
    const { key, provider } = yield* accountKey(instanceId, listed, cwd);
    const now = yield* Clock.currentTimeMillis;
    refresh(now);
    const accountId = launchKey(key, model);
    const account = accountFor(accountId);
    if (provider) updateLogin(account, provider);
    // Both can apply. The later one says when this launch can start.
    let quotaReset = account.quota?.reset ?? 0;
    let reset = modelReset(account, model);
    if (newLaunch) {
      // Nothing has to fail first: a usage check can already show the allowance as spent.
      const checked = checkedResets(provider, model, now);
      quotaReset = Math.max(quotaReset, checked.account);
      reset = Math.max(reset, checked.model);
    }
    const waits = !newLaunch && attemptId !== undefined;
    const spentUntil = Math.max(quotaReset, reset);
    if (waits && spentUntil > now && spentUntil <= held.quotaWaitUntil)
      return { recheckIn: Math.min(spentUntil - now, QUOTA_RECHECK_MS) };
    if (spentUntil > now)
      return yield* reset > quotaReset
        ? refuse(request, "model_usage_limit", reset)
        : refuse(request, "usage_limit", quotaReset);
    const { pressure } = account;
    const reserved = starts.get(threadId);
    // A sign-in that changed since the place was taken needs one on the account it uses now.
    const moved = reserved !== undefined && reserved.account !== accountId;
    const blockedUntil = pressure.phase === "healthy" ? now : Math.max(now, pressure.blockedUntil);
    const opensAt =
      pressure.phase === "healthy" || !newLaunch
        ? blockedUntil
        : Math.max(blockedUntil, (moved ? undefined : reserved?.opensAt) ?? pressure.nextAt);
    const wait = opensAt - now;
    if (!waits && wait > 0 && paced + wait > MAX_PACING_MS)
      return yield* refuse(
        request,
        opensAt > blockedUntil ? "capacity" : "provider_rate_limit",
        opensAt,
      );
    if (newLaunch && (reserved === undefined || moved) && startsAreFull(threadId, accountId, now))
      return yield* refuse(request, "capacity");

    const start = reserved ?? { account: accountId, since: now, holds: 0 };
    if (moved) {
      start.account = accountId;
      start.opensAt = undefined;
    }
    starts.set(threadId, start);
    if (held.start !== start) {
      if (held.start) held.start.holds--;
      start.holds++;
      held.start = start;
    }
    if (pressure.phase !== "healthy" && start.opensAt === undefined)
      account.pressure = {
        ...pressure,
        nextAt: Math.max(pressure.nextAt, opensAt + spacing(pressure.limit)),
      };
    start.opensAt = attemptId === undefined && pressure.phase !== "healthy" ? opensAt : undefined;
    if (attemptId !== undefined)
      account.launches.set(attemptId, { threadId, launchedAt: opensAt, phase: "granted" });
    return { account, wait };
  });

  const holdStart = Effect.gen(function* () {
    const held: { start?: Start; readonly quotaWaitUntil: number } = {
      quotaWaitUntil: (yield* Clock.currentTimeMillis) + MAX_QUOTA_WAIT_MS,
    };
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (held.start) held.start.holds--;
      }),
    );
    return held;
  });

  return DelegateLaunches.of({
    reserve: Effect.fn("DelegateLaunches.reserve")(function* (request) {
      yield* admit(request, yield* holdStart, 0);
    }),
    acquire: Effect.fn("DelegateLaunches.acquire")(function* (attemptId, request) {
      const held = yield* holdStart;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const { launches } of accounts.values()) {
            const launch = launches.get(attemptId);
            if (launch && launch.acceptedAt === undefined) launches.delete(attemptId);
          }
        }),
      );
      let admissions = 0;
      let paced = 0;
      let account: Account | undefined;
      let waiting = false;
      const setWaiting = (next: boolean) =>
        Effect.suspend(() => {
          if (request.newLaunch || waiting === next) return Effect.void;
          waiting = next;
          return request.onWaiting?.(next) ?? Effect.void;
        });
      const admission = Effect.gen(function* () {
        account?.launches.delete(attemptId);
        let admitted = yield* admit(request, held, paced, attemptId);
        while (admitted.recheckIn !== undefined) {
          yield* setWaiting(true);
          yield* Effect.sleep(admitted.recheckIn);
          admitted = yield* admit(request, held, paced, attemptId);
        }
        account = admitted.account;
        if (admitted.wait > 0) {
          paced += admitted.wait;
          yield* setWaiting(true);
          yield* Effect.sleep(admitted.wait);
        } else if (++admissions > MAX_ADMISSIONS) {
          // Nothing blocked it, yet every admission so far was withdrawn. That was the account.
          return yield* refuse(request, "account_changed");
        }
        yield* setWaiting(false);
      });
      yield* admission;
      const valid = Effect.gen(function* () {
        const current = yield* accountKey(request.instanceId, undefined, request.cwd);
        const now = yield* Clock.currentTimeMillis;
        refresh(now);
        const held = accounts.get(launchKey(current.key, request.model));
        if (!held || held !== account) return false;
        if (current.provider) updateLogin(held, current.provider);
        const launch = held.launches.get(attemptId);
        if (
          !launch ||
          launch.phase === "stale" ||
          held.quota?.reset ||
          modelReset(held, request.model)
        )
          return false;
        if (launch.phase === "starting") return true;
        const { pressure } = held;
        if (pressure.phase !== "healthy") {
          if (pressure.blockedUntil > now) return false;
          if (request.newLaunch) {
            // Launches held up since their openings, such as by one checkout, can arrive together.
            // Half the spacing allows for ordinary delay: the last one opening a little late must
            // not cost this one an opening it is on time for.
            const apart = spacing(pressure.limit);
            if (now - pressure.openedAt < apart / 2) return false;
            held.pressure = {
              ...pressure,
              openedAt: now,
              nextAt: Math.max(pressure.nextAt, now + apart),
            };
          }
        }
        launch.launchedAt = now;
        launch.phase = "starting";
        return true;
      });
      return { valid, retry: admission };
    }),
    accepted: Effect.fn("DelegateLaunches.accepted")(function* (attemptId) {
      for (const account of accounts.values()) {
        const launch = account.launches.get(attemptId);
        if (!launch || launch.acceptedAt !== undefined) continue;
        starts.delete(launch.threadId);
        if (launch.phase === "stale") account.launches.delete(attemptId);
        else launch.acceptedAt = yield* Clock.currentTimeMillis;
        return;
      }
    }),
    signIn: Effect.fn("DelegateLaunches.signIn")(function* (instanceId, model) {
      const cached =
        providers && (yield* providers.getProviders).find((p) => p.instanceId === instanceId);
      const binding = yield* bindingOf(instanceId);
      const { key, provider } = yield* accountKey(instanceId, cached);
      const account = accounts.get(launchKey(key, model));
      if (account && provider) updateLogin(account, provider);
      // A failed probe names nobody, so fall back to the last listing that did.
      const auth =
        account?.login?.auth ??
        (provider?.auth.status === "authenticated" ? provider.auth : cached?.auth);
      return { binding, auth };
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
      refresh(now);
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
      const model = restoring ? item.model : context?.model;
      const key = launchKey(source.key, model);
      const current =
        "workspaceKey" in source && source.provider
          ? [...(latest.get(key) ?? []), ...usageReports(source.provider)]
          : latest.get(key);
      const account = accountFor(key);
      // Without a listing yet, its own check still says whose limit this is.
      for (const report of current ?? (source.provider ? [source.provider] : []))
        updateLogin(account, report);
      const auth: ServerProvider["auth"] | undefined = account.login?.auth ?? source.provider?.auth;
      // Work that began before another account signed in met its own account's limit, not this one's.
      const started = context?.startedSignIn;
      if (
        started &&
        (started.binding !== (yield* bindingOf(instanceId)) ||
          (started.auth && auth && loginChanged(started.auth, auth)))
      )
        return;
      const retryLogin = !restoring && item.status === "running" ? auth : undefined;
      const sessionCurrent = context?.isUsageLoginCurrent?.(retryLogin);
      if (sessionCurrent === false) return;
      // A running retry from a fresh session can precede its own alias's login report.
      if (
        !restoring &&
        !(sessionCurrent && retryLogin?.email && retryLogin.workspaceId) &&
        source.provider &&
        auth &&
        loginChanged(source.provider.auth, auth)
      )
        return;
      if (!checkQuota && !modelCooldown) {
        limit(account, now, until);
        return;
      }
      // Persisted failures identify an instance, not its current login. After a
      // restart only the current account's own exhausted windows can set a deadline.
      const hold: QuotaHold = {
        ...(restoring && { candidateUntil: reset }),
        ...(model && { source: { instanceId, model, driver: source.provider?.driver } }),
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
      if (modelCooldown?.resetAt) {
        const { model, resetAt, windowId } = modelCooldown;
        const end = Date.parse(resetAt);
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
      if (!checkQuota) return;
      const quota = current ? reconcileQuota(hold, current, now) : hold;
      // A gateway refusal identifies one route. Other models can use different upstreams.
      if (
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
          };
        }
      }
      if (!restoring || quota?.reset) limit(account, now, until);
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
        return;
      }
    }),
  });
});

export const layer = Layer.effect(DelegateLaunches, make);
