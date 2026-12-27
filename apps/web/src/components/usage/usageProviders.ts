import * as Schema from "effect/Schema";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { UsageProviderKind, UsageReportingKind } from "@t3tools/contracts/usage";

import type { UsageMetric } from "./usageShortcuts";

export const isNativeUsageProvider = Schema.is(UsageProviderKind);

type UsageProviderPresentation = {
  readonly label: string;
  readonly color: string;
  readonly driverKind: ProviderDriverKind;
};

export const PROVIDER_PRESENTATION = {
  codex: {
    label: "Codex",
    color: "var(--contrast-foreground)",
    driverKind: ProviderDriverKind.make("codex"),
  },
  claude: {
    label: "Claude Code",
    color: "#d97757",
    driverKind: ProviderDriverKind.make("claudeAgent"),
  },
  grok: {
    label: PROVIDER_DISPLAY_NAMES[ProviderDriverKind.make("grok")] ?? "Grok",
    color: "color-mix(in oklab, var(--contrast-foreground) 72%, var(--background))",
    driverKind: ProviderDriverKind.make("grok"),
  },
  cursor: {
    label: PROVIDER_DISPLAY_NAMES[ProviderDriverKind.make("cursor")] ?? "Grok Build",
    color: "#8b8b8b",
    driverKind: ProviderDriverKind.make("cursor"),
  },
  opencode: {
    label: "OpenCode",
    color: "#5b9bbd",
    driverKind: ProviderDriverKind.make("opencode"),
  },
  antigravity: {
    label: "Antigravity",
    color: "#8c7bd1",
    driverKind: ProviderDriverKind.make("antigravity"),
  },
  pi: {
    label: "Pi",
    color: "#4d9f8a",
    driverKind: ProviderDriverKind.make("pi"),
  },
  githubCopilot: {
    label: "GitHub Copilot",
    color: "#be62bb",
    driverKind: ProviderDriverKind.make("githubCopilot"),
  },
  muse: {
    label: "Muse Code",
    color: "#0866ff",
    driverKind: ProviderDriverKind.make("muse"),
  },
} satisfies Record<UsageProviderKind, UsageProviderPresentation>;

export const REPORTING_PRESENTATION = {
  ...PROVIDER_PRESENTATION,
  omp: { label: "OMP", color: "#c28a23", driverKind: null },
  "9router": { label: "9Router", color: "#ca568c", driverKind: null },
};

/** Providers whose logo already carries their chart color. The rest need a swatch to key the chart. */
export const LOGO_IS_CHART_KEY: ReadonlySet<UsageReportingKind> = new Set([
  "codex",
  "claude",
  "omp",
  "9router",
]);

export const PROVIDER_ORDER = UsageReportingKind.literals;

export function providersWithUsage(
  totals: readonly {
    readonly provider: UsageReportingKind;
    readonly costUsd: number;
    readonly totalTokens: number;
  }[],
): readonly UsageReportingKind[] {
  const active = new Set(
    totals
      .filter((entry) => entry.totalTokens > 0 || entry.costUsd > 0)
      .map((entry) => entry.provider),
  );
  return PROVIDER_ORDER.filter((provider) => active.has(provider));
}

export function rankProvidersByMetric(
  providers: readonly UsageReportingKind[],
  totals: readonly {
    readonly provider: UsageReportingKind;
    readonly costUsd: number;
    readonly totalTokens: number;
  }[],
  metric: UsageMetric,
): readonly UsageReportingKind[] {
  const field = metric === "cost" ? "costUsd" : "totalTokens";
  const value = (provider: UsageReportingKind) =>
    totals.find((entry) => entry.provider === provider)?.[field] ?? 0;
  return providers.toSorted((left, right) => value(right) - value(left));
}
