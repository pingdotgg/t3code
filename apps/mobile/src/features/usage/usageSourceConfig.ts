import {
  type HttpUsageLimitSourceFormat,
  type ProviderInstanceId,
  type SettingsSecretValue,
  type UsageLimitSourceConfig,
  UsageLimitSourceId,
} from "@t3tools/contracts";

export const DEFAULT_OPENAI_COSTS_URL = "https://api.openai.com/v1/organization/costs";
export const DEFAULT_OPENAI_MONTHLY_BUDGET_USD = "200";
export const DEFAULT_MEITUAN_OIDC_URL = "https://ssosv.sankuai.com";

export function parseCookieDomainsInput(raw: string): ReadonlyArray<string> {
  const seen = new Set<string>();
  const domains: Array<string> = [];
  for (const part of raw.split(/[\s,;]+/)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    domains.push(trimmed);
  }
  return domains;
}

export function parseMonthlyBudgetInput(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export function isHttpSourceUrl(value: string): boolean {
  const endpoint = URL.parse(value.trim());
  return (
    endpoint !== null &&
    /^https?:$/.test(endpoint.protocol) &&
    !endpoint.username &&
    !endpoint.password
  );
}

/**
 * Allocates an id for a source the form is about to create. It never reuses a saved entry's id,
 * even when the URL matches: submitting with an existing id would silently replace that source's
 * key, bindings, and switch. Editing a source passes its own id instead of calling this.
 */
export function sourceIdFromUrl(
  url: string,
  sources: Readonly<Record<string, UsageLimitSourceConfig>>,
  kind: "http" | "cliproxy" = "http",
): UsageLimitSourceId {
  const trimmed = url.trim();
  let host = trimmed;
  try {
    host = new URL(trimmed).host;
  } catch {}
  const slug = host
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const base = `${kind}-${slug || "source"}`;
  let id = base;
  for (let suffix = 2; id in sources; suffix += 1) {
    id = `${base}-${suffix}`;
  }
  return UsageLimitSourceId.make(id);
}

/**
 * Builds the config a form submits. Fields the form does not edit, such as a future format
 * option or a saved account binding, stay from the existing source instead of being dropped.
 */
export function buildUsageLimitSourceConfig(input: {
  readonly existing?: UsageLimitSourceConfig;
  readonly format: HttpUsageLimitSourceFormat;
  readonly label: string;
  readonly url: string;
  readonly managementKey: SettingsSecretValue;
  readonly cookieDomainsText: string;
  readonly monthlyBudgetUsd: number | null;
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly accountBindings?: UsageLimitSourceConfig["accountBindings"];
  readonly enabled: boolean;
}): UsageLimitSourceConfig {
  // Copy through a mutable record so managed fields can be added or removed without touching the
  // saved object, while fields this form does not edit stay as they were.
  const next: Record<string, unknown> = {
    ...input.existing,
    kind: "http",
    url: input.url.trim(),
    managementKey: input.managementKey,
    enabled: input.enabled,
  };
  const label = input.label.trim();
  if (label) next.label = label;
  else delete next.label;

  if (input.format === "openaiCosts") {
    next.format = "openaiCosts";
    if (input.monthlyBudgetUsd !== null) next.monthlyBudgetUsd = input.monthlyBudgetUsd;
    else delete next.monthlyBudgetUsd;
    if (input.providerInstanceId) next.providerInstanceId = input.providerInstanceId;
    else delete next.providerInstanceId;
    delete next.cookieDomains;
    delete next.accountBindings;
  } else if (input.format === "meituanOidc") {
    next.format = "meituanOidc";
    next.url = input.url.trim() || DEFAULT_MEITUAN_OIDC_URL;
    next.managementKey = "";
    delete next.monthlyBudgetUsd;
    delete next.providerInstanceId;
    delete next.cookieDomains;
    if (input.accountBindings !== undefined) next.accountBindings = input.accountBindings;
  } else {
    // Quota is the default format, so its config carries no format field.
    delete next.format;
    delete next.monthlyBudgetUsd;
    delete next.providerInstanceId;
    const cookieDomains = parseCookieDomainsInput(input.cookieDomainsText);
    if (cookieDomains.length > 0) next.cookieDomains = [...cookieDomains];
    else delete next.cookieDomains;
    if (input.accountBindings !== undefined) next.accountBindings = input.accountBindings;
  }
  return next as UsageLimitSourceConfig;
}
