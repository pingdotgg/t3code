import type { UsageProviderKind } from "@t3tools/contracts";

import { PROVIDER_DISPLAY_NAMES, ProviderDriverKind } from "@t3tools/contracts";

import type { UsageMetric } from "./usageShortcuts";

type UsageProviderPresentation = {
  readonly label: string;
  readonly color: string;
  readonly driverKind: ProviderDriverKind;
};

export const PROVIDER_PRESENTATION = {
  codex: {
    label: "Codex",
    color: "var(--usage-codex, var(--contrast-foreground))",
    driverKind: ProviderDriverKind.make("codex"),
  },
  claude: {
    label: "Claude Code",
    color: "var(--usage-claude, #d97757)",
    driverKind: ProviderDriverKind.make("claudeAgent"),
  },
  grok: {
    label: PROVIDER_DISPLAY_NAMES[ProviderDriverKind.make("grok")] ?? "Grok",
    color:
      "var(--usage-grok, color-mix(in oklab, var(--contrast-foreground) 72%, var(--background)))",
    driverKind: ProviderDriverKind.make("grok"),
  },
  cursor: {
    label: PROVIDER_DISPLAY_NAMES[ProviderDriverKind.make("cursor")] ?? "Cursor",
    color: "var(--usage-cursor, #8b8b8b)",
    driverKind: ProviderDriverKind.make("cursor"),
  },
  opencode: {
    label: "OpenCode",
    color: "var(--usage-opencode, #5b9bbd)",
    driverKind: ProviderDriverKind.make("opencode"),
  },
  antigravity: {
    label: "Antigravity",
    color: "var(--usage-antigravity, #8c7bd1)",
    driverKind: ProviderDriverKind.make("antigravity"),
  },
  pi: {
    label: "Pi",
    color: "var(--usage-pi, #4d9f8a)",
    driverKind: ProviderDriverKind.make("pi"),
  },
  codey: {
    // oxlint-disable-next-line t3code/no-untranslated-copy -- provider name
    label: "Codey",
    color: "var(--usage-codey, #bd892c)",
    driverKind: ProviderDriverKind.make("codey"),
  },
  muse: {
    label: "Muse Code",
    color: "var(--usage-muse, #0866ff)",
    driverKind: ProviderDriverKind.make("muse"),
  },
} satisfies Record<UsageProviderKind, UsageProviderPresentation>;

export const PROVIDER_ORDER = Object.keys(PROVIDER_PRESENTATION) as UsageProviderKind[];

export function providersWithUsage(
  totals: readonly {
    readonly provider: UsageProviderKind;
    readonly costUsd: number;
    readonly totalTokens: number;
  }[],
): readonly UsageProviderKind[] {
  const active = new Set(
    totals
      .filter((entry) => entry.totalTokens > 0 || entry.costUsd > 0)
      .map((entry) => entry.provider),
  );
  return PROVIDER_ORDER.filter((provider) => active.has(provider));
}

export function rankProvidersByMetric(
  providers: readonly UsageProviderKind[],
  totals: readonly {
    readonly provider: UsageProviderKind;
    readonly costUsd: number;
    readonly totalTokens: number;
  }[],
  metric: UsageMetric,
): readonly UsageProviderKind[] {
  const field = metric === "cost" ? "costUsd" : "totalTokens";
  const value = (provider: UsageProviderKind) =>
    totals.find((entry) => entry.provider === provider)?.[field] ?? 0;
  return providers.toSorted((left, right) => value(right) - value(left));
}
