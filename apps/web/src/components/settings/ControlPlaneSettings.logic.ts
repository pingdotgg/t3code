import type { AttentionItem, TreeTokenBreakdown } from "@t3tools/contracts";

export interface ParsedStretchContinuePayload {
  readonly stretchId: string;
  readonly pauseToken: string;
}

export function parseStretchContinuePayload(
  item: AttentionItem,
): ParsedStretchContinuePayload | null {
  if (item.kind !== "stretch_paused" || item.actionPayloadJson === null) {
    return null;
  }
  try {
    const parsed = JSON.parse(item.actionPayloadJson) as Record<string, unknown>;
    if (
      typeof parsed.stretchId === "string" &&
      parsed.stretchId.trim().length > 0 &&
      typeof parsed.pauseToken === "string" &&
      parsed.pauseToken.trim().length > 0
    ) {
      return {
        stretchId: parsed.stretchId,
        pauseToken: parsed.pauseToken,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function formatTokenCount(value: number): string {
  if (value >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(2)}M`;
  }
  if (value >= 1_000) {
    return `${(value / 1_000).toFixed(1)}k`;
  }
  return String(value);
}

export function formatUsd(value: number): string {
  if (value === 0) return "$0.00";
  if (value < 0.01) return `$${value.toFixed(4)}`;
  return `$${value.toFixed(2)}`;
}

export function formatIsoShort(iso: string | null | undefined): string {
  if (!iso) return "-";
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return iso;
  return new Date(parsed).toLocaleString();
}

export function cacheHitRatioPercent(tokens: TreeTokenBreakdown): number {
  const totalInput = tokens.uncachedInputTokens + tokens.cachedInputTokens;
  if (totalInput <= 0) return 0;
  return Math.round((tokens.cachedInputTokens / totalInput) * 100);
}
