import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { TrimmedString } from "../baseSchemas.ts";
import type { OrchestrationV2IdleCompaction } from "../orchestrationV2.ts";

/**
 * The prefix of the message id of an idle-level compaction. Its wire marker stays
 * "beforeCacheExpires", because a server one build older fails a whole thread on a marker it does
 * not know, and a rollback must still open every thread.
 */
export const WHILE_IDLE_COMPACTION_ID_PREFIX = "idle-compact-while-idle:";

/**
 * The prefix of the message id of an automatic context-window compaction (such as Antigravity's
 * post-turn threshold). Its wire marker also stays "beforeCacheExpires" for rollback compatibility.
 */
export const AUTO_WINDOW_COMPACTION_ID_PREFIX = "idle-compact-auto-window:";

export type IdleCompactionLevel = OrchestrationV2IdleCompaction | "whileIdle" | "autoWindow";

export const ANTIGRAVITY_AUTO_COMPACT_WINDOW_DEFAULT = 256_000;
const ANTIGRAVITY_AUTO_COMPACT_WINDOW_PATTERN = /^(?:|0|[1-9]\d{5}|1000000)$/;

/**
 * Effective Antigravity auto-compact threshold: 256,000 when unset or invalid, null when "0",
 * or the configured integer between 100,000 and 1,000,000.
 */
export const parseAntigravityAutoCompactWindow = (value: string): number | null => {
  const trimmed = value.trim();
  if (trimmed === "") return ANTIGRAVITY_AUTO_COMPACT_WINDOW_DEFAULT;
  if (trimmed === "0") return null;
  return /^(?:[1-9]\d{5}|1000000)$/.test(trimmed)
    ? Number(trimmed)
    : ANTIGRAVITY_AUTO_COMPACT_WINDOW_DEFAULT;
};

export const AntigravityAutoCompactWindowSettings = {
  autoCompactWindow: TrimmedString.check(
    Schema.isPattern(ANTIGRAVITY_AUTO_COMPACT_WINDOW_PATTERN),
  ).pipe(
    Schema.withDecodingDefault(Effect.succeed("")),
    Schema.annotateKey({
      title: "Auto-compact after",
      description:
        "Compact after 100,000 to 1,000,000 tokens. Leave empty for 256,000, or enter 0 to disable.",
      providerSettingsForm: {
        placeholder: "256000",
        clearWhenEmpty: "omit",
      },
    }),
  ),
};

/** The Compact chip reads its own constant, so these defaults do not move it. */
export const COMPACT_WHEN_IDLE_DEFAULTS = { cacheTokens: 200_000, tokens: 400_000, minutes: 15 };

export const COMPACT_WHEN_IDLE_MAX = { tokens: 9_999_999, minutes: 9_999 };

/**
 * A stored value as the server reads it: a whole number from 1 to `max` in plain digits with no
 * leading zeros, else null.
 */
export const parseCompactWhenIdleCount = (value: string, max: number) =>
  /^[1-9]\d*$/.test(value) && Number(value) <= max ? Number(value) : null;

// Any text decodes, because a failed decode makes the server use default settings until the file
// is fixed. The server keeps the default for any value `parseCompactWhenIdleCount` rejects.
const Count = TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed("")));

/**
 * Not a new `idleCompaction` mode: shipped clients and older servers decode that field strictly,
 * so "Compact when idle" is "Before the cache expires" plus `compactWhenIdle`.
 */
export const CompactWhenIdleSettings = {
  compactWhenIdle: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  compactBeforeCacheExpiresTokens: Count,
  compactWhenIdleTokens: Count,
  compactWhenIdleMinutes: Count,
};

export const CompactWhenIdleSettingsPatch = {
  compactWhenIdle: Schema.optionalKey(Schema.Boolean),
  compactBeforeCacheExpiresTokens: Schema.optionalKey(TrimmedString),
  compactWhenIdleTokens: Schema.optionalKey(TrimmedString),
  compactWhenIdleMinutes: Schema.optionalKey(TrimmedString),
};
