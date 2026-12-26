import {
  DEFAULT_EFFICIENT_CONTEXT_LIMIT_TOKENS,
  MAX_EFFICIENT_CONTEXT_LIMIT_TOKENS,
  MIN_EFFICIENT_CONTEXT_LIMIT_TOKENS,
} from "@t3tools/contracts/settings";

const CONTEXT_ROTATION_WARN_RATIO = 0.9;

export type ContextRotationLevel = "none" | "warning" | "error";

export const CONTEXT_ROTATION_SUMMARY_PROMPT =
  "Before we rotate to a fresh thread, write a concise Technical decisions summary covering: files changed, key invariants and constraints, rejected approaches, and verified state.";

/** Classifies context occupancy against the user's configured efficient context limit. */
export function classifyContextRotation(
  usedTokens: number | null | undefined,
  limitTokens: number | null = DEFAULT_EFFICIENT_CONTEXT_LIMIT_TOKENS,
): ContextRotationLevel {
  if (
    limitTokens === null ||
    typeof limitTokens !== "number" ||
    !Number.isFinite(limitTokens) ||
    limitTokens <= 0 ||
    typeof usedTokens !== "number" ||
    !Number.isFinite(usedTokens)
  ) {
    return "none";
  }
  if (usedTokens >= limitTokens) {
    return "error";
  }
  const warnThreshold = Math.round(limitTokens * CONTEXT_ROTATION_WARN_RATIO);
  if (usedTokens >= warnThreshold) {
    return "warning";
  }
  return "none";
}

/** Parses user input like "180k", "0.2m", "200000", or ""/"off" into a validated token limit. */
export function parseEfficientContextLimitInput(
  raw: string,
): { readonly ok: true; readonly value: number | null } | { readonly ok: false } {
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/[\s,_]+/g, "");
  if (normalized === "" || normalized === "off" || normalized === "none" || normalized === "0") {
    return { ok: true, value: null };
  }
  const match = /^(\d+(?:\.\d+)?)([km])?$/.exec(normalized);
  if (!match) {
    return { ok: false };
  }
  const base = Number(match[1]);
  if (!Number.isFinite(base)) {
    return { ok: false };
  }
  const suffix = match[2];
  const multiplier = suffix === "m" ? 1_000_000 : suffix === "k" ? 1_000 : 1;
  const tokens = base * multiplier;
  if (
    !Number.isSafeInteger(tokens) ||
    tokens < MIN_EFFICIENT_CONTEXT_LIMIT_TOKENS ||
    tokens > MAX_EFFICIENT_CONTEXT_LIMIT_TOKENS
  ) {
    return { ok: false };
  }
  return { ok: true, value: tokens };
}

/** Re-shows a dismissed warning banner if the thread later crosses the critical limit. */
export function shouldShowContextRotationBanner(input: {
  readonly level: ContextRotationLevel;
  readonly dismissedLevel: ContextRotationLevel | null;
}): boolean {
  if (input.level === "none") {
    return false;
  }
  if (input.dismissedLevel === null || input.dismissedLevel === "none") {
    return true;
  }
  return input.level === "error" && input.dismissedLevel === "warning";
}
