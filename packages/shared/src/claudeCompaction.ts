/** Adapter and client match these dialog strings; reword them only here. */
export const CLAUDE_RESUME_COMPACTION_NEVER_ANSWER = "Don't ask again";
export const CLAUDE_RESUME_COMPACTION_COMPACT_ANSWER = "Compact and continue";

export function formatClaudeResumeCompactionQuestion(input: {
  readonly ageMinutes: number;
  readonly estimatedTokens: number;
}): string {
  const ageLabel =
    input.ageMinutes >= 60
      ? `${Math.floor(input.ageMinutes / 60)}h ${input.ageMinutes % 60}m`
      : `${input.ageMinutes}m`;
  return `This session is ${ageLabel} old and uses ${input.estimatedTokens.toLocaleString("en-US")} tokens. Compact it before continuing?`;
}

const CLAUDE_RESUME_COMPACTION_QUESTION_PATTERN =
  /^This session is (\d+h \d+m|\d+m) old and uses \d{1,3}(?:,\d{3})* tokens\. Compact it before continuing\?$/u;

export function isClaudeResumeCompactionQuestion(question: string): boolean {
  return CLAUDE_RESUME_COMPACTION_QUESTION_PATTERN.test(question);
}

/**
 * The session age from an answered resume question whose answer was to compact, or null. Answers
 * are keyed by question id, and the id may itself be the question text.
 */
export function claudeResumeCompactionAge(questionAnswer: {
  readonly questionTextById?: Readonly<Record<string, string>> | undefined;
  readonly answers: Readonly<Record<string, unknown>>;
}): string | null {
  for (const [id, answer] of Object.entries(questionAnswer.answers)) {
    const age = CLAUDE_RESUME_COMPACTION_QUESTION_PATTERN.exec(
      questionAnswer.questionTextById?.[id] ?? id,
    )?.[1];
    const chosen = Array.isArray(answer) ? answer : [answer];
    if (age !== undefined && chosen.includes(CLAUDE_RESUME_COMPACTION_COMPACT_ANSWER)) return age;
  }
  return null;
}

/**
 * Context size below which T3 does not suggest or run a Claude compaction:
 * the stale-thread Compact chip and idle compaction. Matches Claude Code's
 * idleCompaction default of 200K.
 */
const COMPACTION_SUGGESTION_MIN_TOKENS = 200_000;

/**
 * Antigravity / Gemini sessions see steep uncached input-token costs once their
 * 5-minute prompt cache expires, so suggest/run idle compaction above 50K tokens.
 */
const ANTIGRAVITY_IDLE_COMPACTION_MIN_TOKENS = 50_000;

/** Default Antigravity / Gemini prompt cache TTL (5 minutes): Flash, Lite, Worker and unknown models. */
export const ANTIGRAVITY_PROMPT_CACHE_TTL_MS = 5 * 60_000;

/** Prompt cache TTL (1 hour) of the larger Antigravity models: Neon, Pro and Orchestrator. */
export const ANTIGRAVITY_LONG_PROMPT_CACHE_TTL_MS = 60 * 60_000;

const ANTIGRAVITY_LONG_CACHE_MODEL_WORDS = new Set(["neon", "pro", "orchestrator"]);

/**
 * The prompt cache TTL for an Antigravity model slug such as `neon` or `gemini-3.1-pro-low`.
 * Matches whole words, so `gemini-3.7-flash-high` and unknown slugs keep the 5-minute default.
 */
export function antigravityPromptCacheTtlMs(model: string | null | undefined): number {
  const isLongCacheModel = (model ?? "")
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .some((word) => ANTIGRAVITY_LONG_CACHE_MODEL_WORDS.has(word));
  return isLongCacheModel ? ANTIGRAVITY_LONG_PROMPT_CACHE_TTL_MS : ANTIGRAVITY_PROMPT_CACHE_TTL_MS;
}

/**
 * Lead time before Antigravity's 5-minute prompt cache expires so compaction
 * runs around 4 minutes of idle time while cache is still warm.
 */
export const ANTIGRAVITY_IDLE_COMPACTION_LEAD_MS = 60_000;

const IDLE_COMPACTION_SUPPORTED_DRIVERS = ["claudeAgent", "antigravity"] as const;
export type IdleCompactionDriver = (typeof IDLE_COMPACTION_SUPPORTED_DRIVERS)[number];

export function supportsIdleCompactionDriver(
  driver: string | null | undefined,
): driver is IdleCompactionDriver {
  return driver === "claudeAgent" || driver === "antigravity";
}

export function idleCompactionMinTokens(driver: IdleCompactionDriver): number {
  return driver === "antigravity"
    ? ANTIGRAVITY_IDLE_COMPACTION_MIN_TOKENS
    : COMPACTION_SUGGESTION_MIN_TOKENS;
}

export function idleCompactionFallbackTtlMs(
  driver: IdleCompactionDriver,
  model?: string | null | undefined,
): number {
  return driver === "antigravity" ? antigravityPromptCacheTtlMs(model) : 70 * 60_000;
}
