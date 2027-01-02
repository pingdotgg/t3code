import type { UsageProviderKind, UsageTokenTotals } from "@t3tools/contracts/usage";
import { msg } from "gt-i18n";
import {
  isModelCostUnknown,
  splitOutputTokens,
  type CategoryCost,
  type ModelTotals,
  type SpeedCost,
} from "@t3tools/shared/usageMerge";

export const PROVIDER_PRESENTATION: Record<
  UsageProviderKind,
  { readonly label: string; readonly color: string; readonly driver: string }
> = {
  codex: { label: "Codex", color: "var(--color-foreground)", driver: "codex" },
  claude: { label: "Claude Code", color: "#d97757", driver: "claudeAgent" },
  grok: {
    label: "Grok Build",
    color: "color-mix(in oklab, var(--color-foreground) 72%, var(--color-background))",
    driver: "grok",
  },
  cursor: { label: "Cursor", color: "#8b8b8b", driver: "cursor" },
  opencode: { label: "OpenCode", color: "#5b9bbd", driver: "opencode" },
  antigravity: { label: "Antigravity", color: "#8c7bd1", driver: "antigravity" },
  pi: { label: "Pi", color: "#4d9f8a", driver: "pi" },
  githubCopilot: { label: "GitHub Copilot", color: "#be62bb", driver: "githubCopilot" },
  muse: { label: "Muse Code", color: "#0866ff", driver: "muse" },
};

export const PROVIDER_ORDER = Object.keys(PROVIDER_PRESENTATION) as UsageProviderKind[];

export const isUsageProviderKind = (value: string): value is UsageProviderKind =>
  value in PROVIDER_PRESENTATION;

export const driverColor = (driver: string) =>
  Object.values(PROVIDER_PRESENTATION).find((entry) => entry.driver === driver)?.color ??
  "var(--color-foreground)";

export const WINDOW_OPTIONS = [
  { days: 1, label: msg("Past 24h"), command: "usage.period.day" },
  { days: 7, label: msg("7 days"), command: "usage.period.week" },
  { days: 30, label: msg("30 days"), command: "usage.period.month" },
  { days: 90, label: msg("90 days"), command: "usage.period.quarter" },
] as const;

export const METRIC_OPTIONS = [
  { value: "cost", label: msg("Cost"), command: "usage.cost" },
  { value: "tokens", label: msg("Tokens"), command: "usage.tokens" },
  { value: "limits", label: msg("Limits"), command: "usage.limits" },
] as const;

export interface ShareSegment {
  /** A `msg()` string; resolve it where it renders. */
  readonly label: string;
  readonly value: number;
  readonly color: string;
}

const ink = (percent: number) =>
  `color-mix(in oklab, var(--color-foreground) ${percent}%, var(--color-background))`;

export function costTypeSegments(cost: CategoryCost): ReadonlyArray<ShareSegment> {
  return [
    { label: msg("Input"), value: cost.input, color: ink(60) },
    { label: msg("Cache read"), value: cost.cacheRead, color: ink(30) },
    { label: msg("Cache write"), value: cost.cacheWrite, color: ink(72) },
    { label: msg("Output"), value: cost.output, color: ink(100) },
    { label: msg("Other"), value: cost.unsplit >= 0.005 ? cost.unsplit : 0, color: ink(44) },
  ];
}

export function tokenTypeSegments(tokens: UsageTokenTotals): ReadonlyArray<ShareSegment> {
  const { thinking, otherOutput } = splitOutputTokens(tokens);
  return [
    { label: msg("Input"), value: tokens.uncachedInputTokens, color: ink(60) },
    { label: msg("Cache read"), value: tokens.cachedInputTokens, color: ink(30) },
    { label: msg("Cache write"), value: tokens.cacheCreationTokens, color: ink(72) },
    { label: msg("Thinking"), value: thinking, color: ink(44) },
    {
      label: thinking > 0 ? msg("Other output") : msg("Output"),
      value: otherOutput,
      color: ink(100),
    },
  ];
}

export function speedCostSegments(cost: SpeedCost): ReadonlyArray<ShareSegment> {
  return [
    { label: msg("Standard"), value: cost.standard, color: ink(34) },
    { label: msg("Fast"), value: cost.fast, color: ink(66) },
    { label: msg("Ultrafast"), value: cost.ultrafast, color: ink(100) },
  ];
}

export const sortModelsByTokens = (models: ReadonlyArray<ModelTotals>) =>
  models.toSorted(
    (left, right) => right.totalTokens - left.totalTokens || right.costUsd - left.costUsd,
  );

export const modelShare = (model: ModelTotals, metric: "cost" | "tokens"): number | null =>
  metric === "tokens" ? model.tokenShare : isModelCostUnknown(model) ? null : model.costShare;

export function cacheHitRate({ tokens }: ModelTotals): number | null {
  const input = tokens.uncachedInputTokens + tokens.cachedInputTokens + tokens.cacheCreationTokens;
  return input === 0 ? null : tokens.cachedInputTokens / input;
}

export function costPerMillionTokens(model: ModelTotals): number | null {
  const pricedTokens = model.totalTokens - model.unpricedTokens;
  return pricedTokens <= 0 || isModelCostUnknown(model)
    ? null
    : (model.costUsd / pricedTokens) * 1_000_000;
}
