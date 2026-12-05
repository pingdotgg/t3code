import { selectUsageHost } from "@t3tools/shared/mtalk/usage/host";
import { ProviderDriverKind, type UsageHubAccountState } from "@t3tools/contracts";
import {
  collectLimitAccounts,
  hubAccountReadingKey,
  hubAccountName,
  limitAccountKeyResolver,
  type LimitAccount,
} from "@t3tools/shared/usageLimits";

type Presentations = Parameters<typeof collectLimitAccounts>[0];
export interface UsageAccountRow {
  readonly key: string;
  readonly account: LimitAccount | undefined;
  readonly state: UsageHubAccountState | undefined;
  readonly checkedAt: string;
  readonly sourceLabel: string;
  readonly name: string;
  readonly secondaryLabel?: string | undefined;
  readonly driver: "claudeAgent" | "codex" | "antigravity";
}

/** Detailed display rows never enter the shared readings or pooled totals. */
export function collectUsageAccountRows(input: Presentations): readonly UsageAccountRow[] {
  const presentations = selectUsageHost(input).presentations;
  const readings = collectLimitAccounts(presentations);
  const rows = new Map<string, UsageAccountRow>();
  const resolveKey = limitAccountKeyResolver(presentations);
  const readingKey = (account: LimitAccount) =>
    account.driver === "antigravity"
      ? account.key
      : (resolveKey({ ...account, usageLimits: account.limits }) ?? account.key);
  for (const [environmentId, presentation] of presentations) {
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      for (const state of source.hubAccountStates ?? []) {
        const listed = source.accounts.find((account) => account.id === state.id) ?? state;
        const identity = {
          ...listed,
          ...state,
          driver: ProviderDriverKind.make(state.driver),
          email: state.email ?? listed.email,
          workspaceId: state.workspaceId ?? listed.workspaceId,
        };
        const key = resolveKey(identity) ?? hubAccountReadingKey(environmentId, source, identity);
        const account = readings.find((reading) => readingKey(reading) === key);
        const previous = rows.get(key);
        if (previous && previous.checkedAt > source.checkedAt) continue;
        rows.set(key, {
          key,
          account,
          state,
          driver: state.driver,
          checkedAt: source.checkedAt,
          sourceLabel: `${presentation.entry.target.label} · ${source.label}`,
          name: state.email ?? hubAccountName(state),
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
    const key = readingKey(account);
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
  const allRows = [...rows.values()];
  const emailOf = (row: UsageAccountRow) =>
    (row.state?.email ?? row.account?.email)?.trim().toLowerCase();
  return allRows
    .map((row) => {
      const email = emailOf(row);
      const duplicateEmail =
        email &&
        allRows.some(
          (other) => other !== row && other.driver === row.driver && emailOf(other) === email,
        );
      const workspaceId = row.state?.workspaceId?.trim() || row.account?.workspaceId?.trim();
      const secondaryLabel = !duplicateEmail
        ? undefined
        : workspaceId
          ? workspaceId.slice(0, 8)
          : row.state && email
            ? hubAccountName(row.state)
                .replace(new RegExp(email.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), "")
                .replace(/^(?:claude|codex)[-_.\s]*/i, "")
                .replace(/^[-_.\s]+|[-_.\s]+$/g, "")
                .replace(/[-_.\s]{2,}/g, "-") || undefined
            : undefined;
      return { ...row, secondaryLabel };
    })
    .sort(
      (a, b) =>
        rank[a.driver] - rank[b.driver] ||
        (b.state?.priority ?? 0) - (a.state?.priority ?? 0) ||
        a.name.localeCompare(b.name),
    );
}

export function usageRowLimits(row: UsageAccountRow, now: number) {
  if (row.account) return row.account.limits;
  return {
    checkedAt: row.state?.observedAt ?? row.checkedAt,
    windows:
      row.state?.disabled || !row.state?.observedAt
        ? []
        : (row.state?.windows ?? []).filter(
            (window) => !window.resetsAt || Date.parse(window.resetsAt) > now,
          ),
  };
}

export function formatUsageNumber(value: string | number, locale: string): string {
  const number = Number(value);
  return Number.isFinite(number)
    ? new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(number)
    : String(value);
}

export function usageRowStatus(row: UsageAccountRow) {
  const state = row.state;
  if (state?.disabled) return "off";
  if (state?.status === "error" || state?.errorText) return "error";
  if (state?.unavailable) return "unavailable";
  return state?.status && !["active", "ready", "ok"].includes(state.status.toLowerCase())
    ? "attention"
    : null;
}
