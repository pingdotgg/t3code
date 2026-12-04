import type { UsageHubAccountState } from "@t3tools/contracts";
import { collectLimitAccounts, type LimitAccount } from "@t3tools/shared/usageLimits";

type Presentations = Parameters<typeof collectLimitAccounts>[0];
export interface UsageAccountRow {
  readonly key: string;
  readonly account: LimitAccount | undefined;
  readonly state: UsageHubAccountState | undefined;
  readonly checkedAt: string;
  readonly sourceLabel: string;
  readonly name: string;
  readonly driver: "claudeAgent" | "codex" | "antigravity";
}

/** Detailed display rows never enter the shared readings or pooled totals. */
export function collectUsageAccountRows(presentations: Presentations): readonly UsageAccountRow[] {
  const readings = collectLimitAccounts(presentations);
  const rows = new Map<string, UsageAccountRow>();
  const keyFor = (driver: string, email: string | undefined, fallback: string) =>
    email?.trim() ? `${driver}:${email.trim().toLowerCase()}` : fallback;
  for (const [environmentId, presentation] of presentations) {
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      for (const state of source.hubAccountStates ?? []) {
        const key = keyFor(state.driver, state.email, `${environmentId}:${source.id}:${state.id}`);
        const previous = rows.get(key);
        if (previous && previous.checkedAt > source.checkedAt) continue;
        const account = readings.find(
          (reading) =>
            reading.driver === state.driver &&
            (state.email
              ? reading.email?.toLowerCase() === state.email.toLowerCase()
              : reading.key === `${environmentId}:${source.id}:${state.id}`),
        );
        rows.set(key, {
          key,
          account,
          state,
          driver: state.driver,
          checkedAt: source.checkedAt,
          sourceLabel: `${presentation.entry.target.label} · ${source.label}`,
          name: state.email ?? state.id,
        });
      }
    }
  }
  for (const account of readings) {
    if (
      account.driver !== "claudeAgent" &&
      account.driver !== "codex" &&
      account.driver !== "antigravity"
    )
      continue;
    const key = keyFor(account.driver, account.email, account.key);
    if (rows.has(key)) continue;
    const mac = account.environments.map((entry) => entry.label).join(", ");
    rows.set(key, {
      key,
      account,
      state: undefined,
      driver:
        account.driver === "claudeAgent"
          ? "claudeAgent"
          : account.driver === "codex"
            ? "codex"
            : "antigravity",
      name:
        account.driver === "antigravity"
          ? mac || account.sourceLabel || "Gemini"
          : (account.email ?? account.displayName ?? account.driver),
      sourceLabel: account.sourceLabel ?? mac,
      checkedAt: account.limits.checkedAt,
    });
  }
  const rank = { claudeAgent: 0, codex: 1, antigravity: 2 };
  return [...rows.values()].sort(
    (a, b) =>
      rank[a.driver] - rank[b.driver] ||
      (b.state?.priority ?? 0) - (a.state?.priority ?? 0) ||
      a.name.localeCompare(b.name),
  );
}

export function usageRowWindows(row: UsageAccountRow) {
  if (row.state?.disabled) return [];
  const windows = row.account?.limits.windows ?? [];
  const recorded = row.state?.windows ?? [];
  return [
    ...windows,
    ...recorded.filter((window) => (window.id.startsWith("quota:") ? windows.length === 0 : true)),
  ];
}
