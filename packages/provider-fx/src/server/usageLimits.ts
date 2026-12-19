import type { ServerProviderUsageLimits, ServerProviderUsageWindow } from "@t3tools/contracts";
import type { FxSettings } from "../settings.ts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  nonEmptyTrimmed,
  providerProbeEnvironment,
  resolveProviderProbeTimeoutMs,
} from "@t3tools/provider-core/server/snapshotProbe";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import { fxBackendEnv, normalizeFxBackendStatus, readFxCli, runFxCli } from "./cli.ts";

/** Built-in fx backends that `fx usage --json` supports (fx 0.0.14+). */
const FX_USAGE_BACKENDS = ["gateway", "codex", "grok"] as const;
export type FxUsageBackendId = (typeof FX_USAGE_BACKENDS)[number];

const TOKEN_PASS_SESSION_WINDOW_MINS = 5 * 60;
/**
 * On a cold AI Gateway cache, `fx usage --json` fetches uncached daily reports
 * before writing JSON; for Codex it also fetches profile and breakdown data
 * sequentially. Both can exceed the 10s auth timeout.
 */
const USAGE_PROBE_TIMEOUT_MS = 30_000;
const PROBE_FAILED_MESSAGE = "fx could not read usage limits.";
const HOUR_SECONDS = 3_600;
const DAY_SECONDS = 86_400;

const FxBudget = Schema.Struct({
  limit: Schema.Finite,
  spent: Schema.Finite,
  period: Schema.Literals(["daily", "weekly", "monthly", "none"]),
});

const FxTokenPassWindow = Schema.Struct({
  limit: Schema.optional(Schema.NullOr(Schema.Union([Schema.String, Schema.Finite]))),
  used: Schema.optional(Schema.NullOr(Schema.Union([Schema.String, Schema.Finite]))),
  used_percent: Schema.optional(Schema.NullOr(Schema.Finite)),
  started_at: Schema.optional(Schema.NullOr(Schema.String)),
  resets_at: Schema.optional(Schema.NullOr(Schema.String)),
});

const FxTokenPass = Schema.Struct({
  granted: Schema.optional(Schema.NullOr(Schema.Union([Schema.String, Schema.Finite]))),
  remaining: Schema.optional(Schema.NullOr(Schema.Union([Schema.String, Schema.Finite]))),
  resets_at: Schema.optional(Schema.NullOr(Schema.String)),
  window: Schema.optional(Schema.NullOr(FxTokenPassWindow)),
});

const FxCodexWindow = Schema.Struct({
  used_percent: Schema.Finite,
  window_seconds: Schema.Finite,
  resets_at_ms: Schema.optional(Schema.NullOr(Schema.Finite)),
});

const FxCodexLimit = Schema.Struct({
  name: Schema.String,
  reached: Schema.optional(Schema.Boolean),
  primary: Schema.optional(Schema.NullOr(FxCodexWindow)),
  secondary: Schema.optional(Schema.NullOr(FxCodexWindow)),
});

const FxCodexUsage = Schema.Struct({
  plan: Schema.optional(Schema.NullOr(Schema.String)),
  limits: Schema.optional(Schema.Array(FxCodexLimit)),
});

const FxGrokUsage = Schema.Struct({
  used_percent: Schema.optional(Schema.NullOr(Schema.Finite)),
  period: Schema.optional(Schema.NullOr(Schema.Literals(["weekly", "monthly"]))),
  resets_at_ms: Schema.optional(Schema.NullOr(Schema.Finite)),
  products: Schema.optional(
    Schema.Array(
      Schema.Struct({
        name: Schema.String,
        used_percent: Schema.Finite,
      }),
    ),
  ),
  settings: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        plan: Schema.optional(Schema.NullOr(Schema.String)),
        usage_url: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
});

const FxUsageResponse = Schema.fromJsonString(
  Schema.Struct({
    kind: Schema.optional(Schema.String),
    source: Schema.optional(Schema.String),
    status: Schema.optional(Schema.Literals(["ready", "fetching", "failed", "unavailable"])),
    reason: Schema.optional(Schema.NullOr(Schema.String)),
    fetched_at_ms: Schema.optional(Schema.NullOr(Schema.Finite)),
    budget: Schema.optional(Schema.NullOr(FxBudget)),
    token_pass: Schema.optional(Schema.NullOr(FxTokenPass)),
    codex: Schema.optional(Schema.NullOr(FxCodexUsage)),
    grok: Schema.optional(Schema.NullOr(FxGrokUsage)),
  }),
);
const decodeFxUsageResponse = Schema.decodeUnknownOption(FxUsageResponse);

const FxStatusAuth = Schema.fromJsonString(
  Schema.Struct({
    auth: Schema.optional(Schema.String),
    team: Schema.optional(Schema.NullOr(Schema.String)),
  }),
);
const decodeFxStatusAuth = Schema.decodeUnknownOption(FxStatusAuth);

export interface FxBackendUsageResult {
  readonly backend: FxUsageBackendId;
  readonly windows: ReadonlyArray<ServerProviderUsageWindow>;
  readonly externalUsage?: { readonly label: string; readonly url: string };
  readonly probeFailed?: boolean;
}

const formatEpochMs = (ms: number | null | undefined): string | undefined => {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return undefined;
  const date = DateTime.make(ms);
  return Option.isSome(date) ? DateTime.formatIso(date.value) : undefined;
};

const formatIsoString = (value: string | null | undefined): string | undefined => {
  const trimmed = nonEmptyTrimmed(value ?? undefined);
  if (trimmed === undefined) return undefined;
  return formatEpochMs(Date.parse(trimmed));
};

const parseAmount = (value: string | number | null | undefined): number | undefined => {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
};

const budgetResetsAt = (
  period: "daily" | "weekly" | "monthly" | "none",
  fetchedAtMs: number | null | undefined,
): string | undefined => {
  if (fetchedAtMs === null || fetchedAtMs === undefined || !Number.isFinite(fetchedAtMs)) {
    return undefined;
  }
  const fetched = DateTime.make(fetchedAtMs);
  if (Option.isNone(fetched)) return undefined;
  const parts = DateTime.toPartsUtc(fetched.value);
  if (period === "daily") {
    return DateTime.formatIso(
      DateTime.add(DateTime.makeUnsafe({ year: parts.year, month: parts.month, day: parts.day }), {
        days: 1,
      }),
    );
  }
  if (period === "monthly") {
    const nextYear = parts.month === 12 ? parts.year + 1 : parts.year;
    const nextMonth = parts.month === 12 ? 1 : parts.month + 1;
    return DateTime.formatIso(DateTime.makeUnsafe({ year: nextYear, month: nextMonth, day: 1 }));
  }
  return undefined;
};

const GATEWAY_BUDGET_METADATA = {
  daily: {
    kind: "other",
    label: "AI Gateway · Daily budget",
    windowDurationMins: 1440,
  },
  weekly: {
    kind: "weekly",
    label: "AI Gateway · Weekly budget",
    windowDurationMins: 10_080,
  },
  monthly: {
    kind: "monthly",
    label: "AI Gateway · Monthly budget",
    windowDurationMins: undefined,
  },
  none: {
    kind: "other",
    label: "AI Gateway · Budget",
    windowDurationMins: undefined,
  },
} as const satisfies Record<
  "daily" | "weekly" | "monthly" | "none",
  {
    readonly kind: ServerProviderUsageWindow["kind"];
    readonly label: string;
    readonly windowDurationMins: number | undefined;
  }
>;

const codexWindowDescriptor = (
  windowSeconds: number,
): { readonly kind: ServerProviderUsageWindow["kind"]; readonly label: string } => {
  if (windowSeconds >= 3 * HOUR_SECONDS && windowSeconds <= 6 * HOUR_SECONDS) {
    return { kind: "session", label: "Session" };
  }
  if (windowSeconds >= 6 * DAY_SECONDS && windowSeconds <= 8 * DAY_SECONDS) {
    return { kind: "weekly", label: "Weekly" };
  }
  if (windowSeconds >= 27 * DAY_SECONDS && windowSeconds <= 35 * DAY_SECONDS) {
    return { kind: "monthly", label: "Monthly" };
  }
  if (windowSeconds === DAY_SECONDS) {
    return { kind: "other", label: "Daily" };
  }
  if (windowSeconds > DAY_SECONDS && windowSeconds % DAY_SECONDS === 0) {
    return { kind: "other", label: `${windowSeconds / DAY_SECONDS}d` };
  }
  if (windowSeconds > 0) {
    return { kind: "other", label: `${Math.max(1, Math.round(windowSeconds / HOUR_SECONDS))}h` };
  }
  return { kind: "other", label: "Limit" };
};

const slugifyLimitName = (name: string): string =>
  name
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "_")
    .replaceAll(/^_+|_+$/g, "") || "limit";

const parseExternalUsage = (
  url: string | null | undefined,
  label: string | null | undefined,
  fallbackLabel: string,
): { readonly label: string; readonly url: string } | undefined => {
  const trimmed = nonEmptyTrimmed(url ?? undefined);
  if (trimmed === undefined) return undefined;
  const parsed = URL.parse(trimmed);
  if (parsed?.protocol !== "http:" && parsed?.protocol !== "https:") return undefined;
  return { label: nonEmptyTrimmed(label ?? undefined) ?? fallbackLabel, url: parsed.href };
};

const isUnsupportedUsageCliError = (code: number, stdout: string, stderr: string): boolean =>
  code === 2 ||
  (code !== 0 &&
    (stdout.includes('"InvalidUsageArgs"') ||
      /unknown (?:command|option|flag)|invalid .*period|usage:\s*fx/i.test(stderr)));

const parseTokenPassWindows = (
  tokenPass: Schema.Schema.Type<typeof FxTokenPass>,
): Array<ServerProviderUsageWindow> => {
  const windows: Array<ServerProviderUsageWindow> = [];
  const granted = parseAmount(tokenPass.granted);
  const remaining = parseAmount(tokenPass.remaining);
  // Matches fx's `token_pass.Usage.showsWindow`: hide the 5-hour cap once the monthly credit is spent.
  const monthlyUsedUp = remaining !== undefined && remaining <= 0;

  if (tokenPass.window && !monthlyUsedUp) {
    const limit = parseAmount(tokenPass.window.limit);
    const used = parseAmount(tokenPass.window.used);
    const usedPercent =
      limit !== undefined && limit > 0 && used !== undefined
        ? clampPercent((used / limit) * 100)
        : tokenPass.window.used_percent !== null && tokenPass.window.used_percent !== undefined
          ? clampPercent(tokenPass.window.used_percent)
          : undefined;
    if (usedPercent !== undefined) {
      const startedAt = formatIsoString(tokenPass.window.started_at);
      const resetsAt = formatIsoString(tokenPass.window.resets_at);
      const startedAtMs = startedAt === undefined ? Number.NaN : Date.parse(startedAt);
      const resetsAtMs = resetsAt === undefined ? Number.NaN : Date.parse(resetsAt);
      const windowDurationMins =
        Number.isFinite(startedAtMs) && Number.isFinite(resetsAtMs) && resetsAtMs > startedAtMs
          ? Math.round((resetsAtMs - startedAtMs) / 60_000)
          : TOKEN_PASS_SESSION_WINDOW_MINS;
      windows.push({
        id: "gateway_token_pass_session",
        kind: "session",
        label: "Token Pass · Session",
        usedPercent,
        ...(resetsAt === undefined ? {} : { resetsAt }),
        ...(windowDurationMins > 0 ? { windowDurationMins } : {}),
      });
    }
  }

  if (granted !== undefined && granted > 0 && remaining !== undefined) {
    const resetsAt = formatIsoString(tokenPass.resets_at);
    windows.push({
      id: "gateway_token_pass_monthly",
      kind: "monthly",
      label: "Token Pass · Monthly",
      usedPercent: clampPercent(((granted - remaining) / granted) * 100),
      ...(resetsAt === undefined ? {} : { resetsAt }),
    });
  }

  return windows;
};

export function parseFxUsageOutput(input: {
  readonly backend: FxUsageBackendId;
  readonly code: number;
  readonly stdout: string;
  readonly stderr?: string;
}): FxBackendUsageResult {
  // Older fx releases reject `usage --period today` with exit 1 + `InvalidUsageArgs` JSON (0.0.13) or exit 2 (0.0.14+).
  if (isUnsupportedUsageCliError(input.code, input.stdout, input.stderr ?? "")) {
    return { backend: input.backend, windows: [] };
  }
  const decoded = Option.getOrUndefined(decodeFxUsageResponse(input.stdout));
  if (decoded === undefined) {
    return { backend: input.backend, windows: [], probeFailed: true };
  }
  if (decoded.status === "unavailable") {
    return { backend: input.backend, windows: [] };
  }

  // fx 0.0.21+ fetches `/coding-agent/v1/credits` before usage reports, so `token_pass` can be
  // populated even when a Hobby team's report fails with `status: "failed", reason: "not_available"`.
  const tokenPassWindows =
    input.backend === "gateway" && decoded.token_pass
      ? parseTokenPassWindows(decoded.token_pass)
      : [];

  if (decoded.status === "failed" || input.code !== 0) {
    if (
      input.backend === "gateway" &&
      decoded.status === "failed" &&
      decoded.reason === "not_available"
    ) {
      return { backend: input.backend, windows: tokenPassWindows };
    }
    return { backend: input.backend, windows: tokenPassWindows, probeFailed: true };
  }

  const windows: ServerProviderUsageWindow[] = [];
  let externalUsage: { readonly label: string; readonly url: string } | undefined;

  if (input.backend === "gateway" && decoded.budget) {
    const { limit, spent, period } = decoded.budget;
    if (limit >= 0 && spent >= 0) {
      const { kind, label, windowDurationMins } = GATEWAY_BUDGET_METADATA[period];
      const resetsAt = budgetResetsAt(period, decoded.fetched_at_ms);
      windows.push({
        id: "gateway_budget",
        kind,
        label,
        usedPercent: limit === 0 ? 100 : clampPercent((spent / limit) * 100),
        ...(resetsAt === undefined ? {} : { resetsAt }),
        ...(windowDurationMins === undefined ? {} : { windowDurationMins }),
      });
    }
  }
  windows.push(...tokenPassWindows);

  if (input.backend === "codex" && decoded.codex?.limits) {
    for (const limit of decoded.codex.limits) {
      const trimmedName = limit.name.trim();
      const isPrimaryCodex = trimmedName.toLowerCase() === "codex" || trimmedName.length === 0;
      const rawSlug = slugifyLimitName(trimmedName);
      const slug = isPrimaryCodex ? "codex" : rawSlug === "codex" ? "additional" : rawSlug;
      for (const [slot, window] of [
        ["primary", limit.primary],
        ["secondary", limit.secondary],
      ] as const) {
        if (!window) continue;
        const { kind, label: durationLabel } = codexWindowDescriptor(window.window_seconds);
        const resetsAt = formatEpochMs(window.resets_at_ms);
        const windowDurationMins =
          window.window_seconds > 0 ? Math.round(window.window_seconds / 60) : undefined;
        windows.push({
          id: `codex_${slug}_${slot}`,
          kind,
          label: isPrimaryCodex
            ? `Codex · ${durationLabel}`
            : `Codex · ${trimmedName} · ${durationLabel}`,
          usedPercent: clampPercent(window.used_percent),
          ...(resetsAt === undefined ? {} : { resetsAt }),
          ...(windowDurationMins === undefined ? {} : { windowDurationMins }),
        });
      }
    }
  }

  if (input.backend === "grok" && decoded.grok) {
    const grok = decoded.grok;
    const resetsAt = formatEpochMs(grok.resets_at_ms);
    if (grok.used_percent !== null && grok.used_percent !== undefined) {
      const kind: ServerProviderUsageWindow["kind"] =
        grok.period === "weekly" ? "weekly" : grok.period === "monthly" ? "monthly" : "other";
      const label =
        grok.period === "weekly"
          ? "Grok · Weekly"
          : grok.period === "monthly"
            ? "Grok · Monthly"
            : "Grok";
      windows.push({
        id: "grok_allowance",
        kind,
        label,
        usedPercent: clampPercent(grok.used_percent),
        ...(resetsAt === undefined ? {} : { resetsAt }),
      });
    }
    if (grok.products && grok.products.length > 0) {
      for (const product of grok.products) {
        const trimmedName = product.name.trim();
        if (trimmedName.length === 0) continue;
        windows.push({
          id: `grok_${slugifyLimitName(trimmedName)}`,
          kind: "other",
          label: `Grok · ${trimmedName}`,
          usedPercent: clampPercent(product.used_percent),
          ...(resetsAt === undefined ? {} : { resetsAt }),
        });
      }
    }
    externalUsage = parseExternalUsage(grok.settings?.usage_url, grok.settings?.plan, "Grok");
  }

  return {
    backend: input.backend,
    windows,
    ...(externalUsage === undefined ? {} : { externalUsage }),
  };
}

export function combineFxUsageResults(input: {
  readonly checkedAt: string;
  readonly signedInBackends: ReadonlyArray<FxUsageBackendId>;
  readonly unknownStatusBackends: ReadonlyArray<FxUsageBackendId>;
  readonly results: ReadonlyArray<FxBackendUsageResult>;
  readonly gatewayTeam?: string | undefined;
}): { readonly usageLimits: ServerProviderUsageLimits; readonly hadPartialFailure: boolean } {
  // All built-in backends explicitly signed out: return bare unsupported so
  // `applyUsageLimitsProbe` clears stale windows from an earlier sign-in.
  if (input.signedInBackends.length === 0 && input.unknownStatusBackends.length === 0) {
    return {
      usageLimits: makeUnavailableUsageLimits({
        checkedAt: input.checkedAt,
        reason: "unsupported",
      }),
      hadPartialFailure: false,
    };
  }

  const windows = input.results.flatMap((result) => result.windows);
  const externalUsage = input.results.find(
    (result) => result.externalUsage !== undefined,
  )?.externalUsage;
  const hadProbeFailure =
    input.unknownStatusBackends.length > 0 ||
    input.results.some((result) => result.probeFailed === true);

  // Only Token Pass is team-wide; AI Gateway budgets are per member, and Codex/Grok are per account.
  // Pool by Vercel team only when Token Pass windows are the sole reported limits so different
  // members' budgets or personal plans are never merged across connected environments.
  const onlyTeamTokenPass =
    windows.length > 0 &&
    windows.every(
      (window) => window.id === "gateway_token_pass" || window.id.startsWith("gateway_token_pass_"),
    );
  const credentialFingerprint =
    onlyTeamTokenPass && input.gatewayTeam !== undefined
      ? `vercel-team:${input.gatewayTeam}`
      : undefined;

  // Return healthy windows without `unavailable` so `collectLimitAccounts` keeps them visible
  // even if an auxiliary probe (such as another backend) failed.
  if (windows.length > 0) {
    return {
      usageLimits: {
        ...makeUsageLimits({ checkedAt: input.checkedAt, windows }),
        ...(credentialFingerprint === undefined ? {} : { credentialFingerprint }),
        ...(externalUsage === undefined ? {} : { externalUsage }),
      },
      hadPartialFailure: hadProbeFailure,
    };
  }

  if (hadProbeFailure) {
    return {
      usageLimits: makeUnavailableUsageLimits({
        checkedAt: input.checkedAt,
        reason: "probeFailed",
        message: PROBE_FAILED_MESSAGE,
      }),
      hadPartialFailure: false,
    };
  }

  return {
    usageLimits: {
      ...makeUnavailableUsageLimits({ checkedAt: input.checkedAt, reason: "unsupported" }),
      ...(externalUsage === undefined ? {} : { externalUsage }),
    },
    hadPartialFailure: false,
  };
}

/** Probes `fx usage --period today --json` for one signed-in built-in backend. */
const probeFxBackendUsage = Effect.fn("probeFxBackendUsage")(function* (
  settings: FxSettings,
  env: NodeJS.ProcessEnv,
  backend: FxUsageBackendId,
): Effect.fn.Return<
  ReadonlyArray<FxBackendUsageResult>,
  never,
  ChildProcessSpawner.ChildProcessSpawner
> {
  const timeoutMs = resolveProviderProbeTimeoutMs("fx", USAGE_PROBE_TIMEOUT_MS, env);
  const result = yield* runFxCli(settings, ["usage", "--period", "today", "--json"], env).pipe(
    Effect.timeoutOption(timeoutMs),
    Effect.result,
  );
  if (Result.isFailure(result) || Option.isNone(result.success)) {
    return [{ backend, windows: [], probeFailed: true }];
  }
  return [parseFxUsageOutput({ backend, ...result.success.value })];
});

/** Standalone Usage -> Limits probe without re-listing fx model catalogs. */
export const readFxUsageLimits = Effect.fn("readFxUsageLimits")(function* (
  settings: FxSettings,
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<
  {
    readonly usageLimits: ServerProviderUsageLimits | undefined;
    readonly auth?: { readonly workspaceId?: string | undefined };
    readonly hadPartialFailure?: boolean;
  },
  never,
  ChildProcessSpawner.ChildProcessSpawner
> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  if (!settings.enabled) {
    return { usageLimits: undefined };
  }
  const probeEnvironment = providerProbeEnvironment(environment);
  const backendChecks = yield* Effect.forEach(
    FX_USAGE_BACKENDS,
    (backend) =>
      Effect.gen(function* () {
        const env = fxBackendEnv(probeEnvironment, backend);
        const status = Option.getOrUndefined(
          Option.flatMap(yield* readFxCli(settings, ["status", "--json"], env), decodeFxStatusAuth),
        );
        const { signedIn, team } = normalizeFxBackendStatus(backend, status?.auth, status?.team);
        const results = signedIn === true ? yield* probeFxBackendUsage(settings, env, backend) : [];
        return { backend, signedIn, team, results };
      }),
    { concurrency: "unbounded" },
  );

  const signedInBackends = backendChecks
    .filter((entry) => entry.signedIn === true)
    .map((entry) => entry.backend);
  const unknownStatusBackends = backendChecks
    .filter((entry) => entry.signedIn === undefined)
    .map((entry) => entry.backend);
  const gatewayTeam = backendChecks.find((entry) => entry.backend === "gateway")?.team;

  const combined = combineFxUsageResults({
    checkedAt,
    signedInBackends,
    unknownStatusBackends,
    results: backendChecks.flatMap((entry) => entry.results),
    gatewayTeam,
  });

  return {
    usageLimits: combined.usageLimits,
    ...(combined.hadPartialFailure ? { hadPartialFailure: true } : {}),
    ...(gatewayTeam === undefined ? {} : { auth: { workspaceId: gatewayTeam } }),
  };
});
