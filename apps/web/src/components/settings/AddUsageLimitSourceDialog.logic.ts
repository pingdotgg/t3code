import { type UnifiedSettings, UsageLimitSourceId } from "@t3tools/contracts";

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

export function sourceIdFromUrl(
  url: string,
  sources: UnifiedSettings["usageLimitSources"],
  kind: "http" | "cliproxy" = "cliproxy",
): UsageLimitSourceId {
  const saved = Object.entries(sources).find(
    ([, source]) => source.kind === kind && source.url === url,
  );
  if (saved) return UsageLimitSourceId.make(saved[0]);
  let host = url;
  try {
    host = new URL(url).host;
  } catch {}
  const slug = host
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  // Settings merge by ID, so adding a different hub must not replace an existing entry.
  const base = `${kind}-${slug || "source"}`;
  let id = base;
  for (let suffix = 2; id in sources; suffix += 1) {
    id = `${base}-${suffix}`;
  }
  return UsageLimitSourceId.make(id);
}
