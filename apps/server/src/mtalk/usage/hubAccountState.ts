import { codexPlanLabel } from "../../provider/CodexProvider.ts";
import type { UsageHubAccountState } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import * as DateTime from "effect/DateTime";

const Quota = Schema.Struct({
  observed_at: Schema.optional(Schema.String),
  signals: Schema.Record(Schema.String, Schema.String),
});
const decodeQuota = Schema.decodeUnknownOption(Quota);

export const hubAuthFileFields = {
  success: Schema.optional(Schema.Unknown),
  failed: Schema.optional(Schema.Unknown),
  priority: Schema.optional(Schema.Unknown),
  status: Schema.optional(Schema.Unknown),
  status_message: Schema.optional(Schema.Unknown),
  unavailable: Schema.optional(Schema.Unknown),
  cooldowns: Schema.optional(Schema.Unknown),
  quota: Schema.optional(Schema.Unknown),
  model_quotas: Schema.optional(Schema.Unknown),
};
const StateInput = Schema.Struct({
  id: Schema.String,
  provider: Schema.String,
  email: Schema.optional(Schema.String),
  disabled: Schema.optional(Schema.Boolean),
  id_token: Schema.optional(
    Schema.Struct({
      plan_type: Schema.optional(Schema.String),
      chatgpt_plan_type: Schema.optional(Schema.String),
    }),
  ),
  ...hubAuthFileFields,
});

const epoch = (value: string | undefined) => {
  const n = Number(value);
  return value && Number.isFinite(n) && n > 0 && n < 8640000000000
    ? DateTime.formatIso(DateTime.makeUnsafe(n * 1000))
    : undefined;
};

function quotaWindows(quota: typeof Quota.Type, prefix: string, model?: string) {
  const signals = new Map(Object.entries(quota.signals).map(([k, v]) => [k.toLowerCase(), v]));
  const windows: UsageHubAccountState["windows"][number][] = [];
  const add = (
    id: string,
    label: string,
    raw: string | undefined,
    reset: string | undefined,
    fraction = false,
  ) => {
    if (raw === undefined || !Number.isFinite(Number(raw))) return;
    const resetsAt = epoch(reset);
    windows.push({
      id: `${prefix}:${id}`,
      label: model ? `${model} · ${label}` : label,
      kind: label.includes("Weekly") ? "weekly" : label === "5-hour" ? "session" : "other",
      usedPercent: Math.min(100, Math.max(0, Number(raw) * (fraction ? 100 : 1))),
      ...(resetsAt ? { resetsAt } : {}),
    });
  };
  for (const [key, label] of [
    ["5h", "5-hour"],
    ["7d", "Weekly"],
    ["7d_oi", "Weekly · other models"],
  ]) {
    add(
      key!,
      label!,
      signals.get(`anthropic-ratelimit-unified-${key}-utilization`),
      signals.get(`anthropic-ratelimit-unified-${key}-reset`),
      true,
    );
  }
  for (const key of ["primary", "secondary"]) {
    const minutes = Number(signals.get(`x-codex-${key}-window-minutes`));
    if (minutes === 0) continue;
    add(
      minutes === 10080 ? "weekly" : key,
      minutes === 10080 ? "Weekly" : minutes === 300 ? "5-hour" : key,
      signals.get(`x-codex-${key}-used-percent`),
      signals.get(`x-codex-${key}-reset-at`),
    );
  }
  return windows;
}

// Unknown cooldown payloads must not invalidate account readings.
function cooldownEnd(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  const ends: string[] = [];
  for (const [key, entry] of Object.entries(value)) {
    if (/^(until|ends_at|expires_at|next_retry_at|retry_at)$/i.test(key)) {
      const parsed = typeof entry === "string" ? Date.parse(entry) : NaN;
      if (Number.isFinite(parsed)) ends.push(DateTime.formatIso(DateTime.makeUnsafe(parsed)));
    } else if (typeof entry === "object") {
      const end = cooldownEnd(entry);
      if (end) ends.push(end);
    }
  }
  return ends.toSorted().at(-1);
}

export function hubAccountState(
  account: typeof StateInput.Type,
  now = 0,
): UsageHubAccountState | undefined {
  const driver =
    account.provider === "claude"
      ? "claudeAgent"
      : account.provider === "codex"
        ? "codex"
        : undefined;
  if (!driver) return;
  const quota = Option.getOrUndefined(decodeQuota(account.quota));
  const modelQuotas =
    account.model_quotas && typeof account.model_quotas === "object"
      ? Object.entries(account.model_quotas).flatMap(([model, raw]) => {
          const decoded = decodeQuota(raw);
          return Option.isSome(decoded) ? [[model, decoded.value] as const] : [];
        })
      : [];
  const signals = quota?.signals;
  const cooldownUntil = cooldownEnd(account.cooldowns);
  const observedAt = DateTime.make(quota?.observed_at ?? "");
  const planType =
    signals?.["X-Codex-Plan-Type"] ??
    account.id_token?.plan_type ??
    account.id_token?.chatgpt_plan_type;
  const plan = driver === "codex" ? codexPlanLabel(planType) : planType;
  const numeric = (value: unknown) => {
    const n =
      typeof value === "number"
        ? value
        : typeof value === "string" && value.trim()
          ? Number(value)
          : NaN;
    return Number.isFinite(n) ? n : undefined;
  };
  const text = (value: unknown) =>
    typeof value === "string" && value.trim() ? value.trim() : undefined;
  const current = (window: UsageHubAccountState["windows"][number]) =>
    !window.resetsAt || Date.parse(window.resetsAt) > now;
  const accountWindows = (quota ? quotaWindows(quota, "quota") : []).filter(current);
  const models = modelQuotas
    .flatMap(([model, quota]) => quotaWindows(quota, model, model))
    .filter(current)
    .filter(
      (window) =>
        !accountWindows.some(
          (account) =>
            account.kind === window.kind &&
            account.usedPercent === window.usedPercent &&
            account.resetsAt === window.resetsAt,
        ),
    );
  return {
    id: account.id,
    driver,
    ...(account.email ? { email: account.email } : {}),
    ...(plan ? { plan } : driver === "claudeAgent" ? { plan: "Claude Subscription" } : {}),
    disabled: account.disabled ?? false,
    priority: numeric(account.priority) ?? 0,
    success: numeric(account.success),
    failed: numeric(account.failed),
    status: text(account.status),
    statusMessage: text(account.status_message),
    unavailable: account.unavailable === true,
    ...(cooldownUntil ? { cooldownUntil } : {}),
    ...(Option.isSome(observedAt) ? { observedAt: DateTime.formatIso(observedAt.value) } : {}),
    ...(signals?.["X-Codex-Credits-Balance"]
      ? { creditBalance: signals["X-Codex-Credits-Balance"] }
      : {}),
    windows: [...accountWindows, ...models],
  };
}

// Only the provider's error payload is exposed; auth-files and management responses may hold tokens.
export function providerErrorText(body: string): string | undefined {
  try {
    const decoded: unknown = JSON.parse(body);
    if (!decoded || typeof decoded !== "object" || !("error" in decoded)) return;
    const error = decoded.error;
    if (typeof error === "string") return error;
    if (!error || typeof error !== "object") return;
    const safe = Object.fromEntries(
      Object.entries(error).filter(
        ([key, value]) =>
          ["type", "message", "code", "param"].includes(key) &&
          (typeof value === "string" || value === null),
      ),
    );
    return Object.keys(safe).length ? JSON.stringify({ error: safe }, null, 2) : undefined;
  } catch {
    return undefined;
  }
}
