import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";
import { formatTokens } from "@t3tools/shared/tokenFormat";

import type { ContextWindowDisplay } from "./contextWindow.ts";

export type ContextWindowTone = "neutral" | "warning" | "error";

export interface ContextWindowGauge {
  readonly percentage: number;
  readonly roundedPercentage: number | null;
  readonly text: string;
  readonly isFull: boolean;
  readonly tone: ContextWindowTone;
}

export interface ContextWindowPopoverCopy {
  readonly label: string;
  readonly detail: string;
  readonly usedSummary: string | null;
  readonly remainingSummary: string | null;
  readonly breakdown: ReadonlyArray<string>;
  readonly autoCompactNote: string | null;
}

export function contextWindowGauge(display: ContextWindowDisplay): ContextWindowGauge {
  if (
    display.status !== "ready" ||
    display.usage.usedPercentage === null ||
    !Number.isFinite(display.usage.usedPercentage)
  ) {
    return {
      percentage: 0,
      roundedPercentage: null,
      text: "--",
      isFull: false,
      tone: "neutral",
    };
  }
  const percentage = Math.max(0, Math.min(100, display.usage.usedPercentage));
  const roundedPercentage = Math.round(percentage);
  const tone: ContextWindowTone =
    roundedPercentage >= 90 ? "error" : roundedPercentage >= 80 ? "warning" : "neutral";
  return {
    percentage,
    roundedPercentage,
    text: `${roundedPercentage}%`,
    isFull: roundedPercentage >= 100,
    tone,
  };
}

export function contextWindowCopy(
  display: ContextWindowDisplay,
  locale: string,
  resolve: MFunctionType = mFallback,
) {
  if (display.status !== "ready") {
    return {
      label: resolve(
        display.status === "updating" ? msg("Context updating") : msg("Context unavailable"),
      ),
      detail: resolve(
        display.status === "updating"
          ? msg("Waiting for context usage for the current model.")
          : msg("Context usage for this session is unavailable."),
      ),
    };
  }
  const { usage } = display;
  const { roundedPercentage } = contextWindowGauge(display);
  return {
    label:
      roundedPercentage === null
        ? resolve(msg("Context: {tokens} tokens"), { tokens: formatTokens(usage.usedTokens) })
        : resolve(msg("Context {percent}%"), { percent: roundedPercentage }),
    detail:
      usage.maxTokens == null
        ? resolve(msg("{used} tokens used. Window limit unavailable."), {
            used: usage.usedTokens.toLocaleString(locale),
          })
        : resolve(msg("{used} / {max} tokens"), {
            used: usage.usedTokens.toLocaleString(locale),
            max: usage.maxTokens.toLocaleString(locale),
          }),
  };
}

function formatContextTokenBreakdown(
  usage: Extract<ContextWindowDisplay, { readonly status: "ready" }>["usage"],
  locale: string,
  resolve: MFunctionType,
): ReadonlyArray<string> {
  const breakdown: string[] = [];
  const {
    inputTokens = null,
    cachedInputTokens = null,
    outputTokens = null,
    reasoningOutputTokens = null,
  } = usage;
  if (inputTokens !== null) {
    breakdown.push(
      cachedInputTokens !== null && cachedInputTokens > 0
        ? resolve(msg("Input: {tokens}, {cached} cached"), {
            tokens: inputTokens.toLocaleString(locale),
            cached: cachedInputTokens.toLocaleString(locale),
          })
        : resolve(msg("Input: {tokens}"), { tokens: inputTokens.toLocaleString(locale) }),
    );
  }
  if (outputTokens !== null) {
    breakdown.push(
      reasoningOutputTokens !== null && reasoningOutputTokens > 0
        ? resolve(msg("Output: {tokens}, {reasoning} reasoning"), {
            tokens: outputTokens.toLocaleString(locale),
            reasoning: reasoningOutputTokens.toLocaleString(locale),
          })
        : resolve(msg("Output: {tokens}"), { tokens: outputTokens.toLocaleString(locale) }),
    );
  } else if (reasoningOutputTokens !== null && reasoningOutputTokens > 0) {
    breakdown.push(
      resolve(msg("Reasoning: {tokens}"), {
        tokens: reasoningOutputTokens.toLocaleString(locale),
      }),
    );
  }
  return breakdown;
}

export function contextWindowPopoverCopy(
  display: ContextWindowDisplay,
  locale: string,
  resolve: MFunctionType = mFallback,
): ContextWindowPopoverCopy {
  const { label, detail } = contextWindowCopy(display, locale, resolve);
  if (display.status !== "ready") {
    return {
      label,
      detail,
      usedSummary: null,
      remainingSummary: null,
      breakdown: [],
      autoCompactNote: null,
    };
  }
  const { usage } = display;
  const { roundedPercentage } = contextWindowGauge(display);
  return {
    label,
    detail,
    usedSummary:
      roundedPercentage !== null ? resolve(msg("{used}% used"), { used: roundedPercentage }) : null,
    remainingSummary:
      usage.maxTokens != null && usage.remainingTokens !== null
        ? resolve(msg("{remaining} tokens remaining"), {
            remaining: usage.remainingTokens.toLocaleString(locale),
          })
        : null,
    breakdown: formatContextTokenBreakdown(usage, locale, resolve),
    autoCompactNote:
      typeof usage.autoCompactThreshold === "number" && usage.autoCompactThreshold > 0
        ? resolve(msg("Compacts automatically at about {tokens} tokens."), {
            tokens: usage.autoCompactThreshold.toLocaleString(locale),
          })
        : null,
  };
}
