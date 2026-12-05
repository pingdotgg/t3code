import {
  AntigravitySettings,
  AUTO_WINDOW_COMPACTION_ID_PREFIX,
  ClaudeSettings,
  COMPACT_WHEN_IDLE_DEFAULTS,
  COMPACT_WHEN_IDLE_MAX,
  compactIdleChoice,
  type IdleCompactionLevel,
  MessageId,
  type OrchestrationV2Run,
  parseAntigravityAutoCompactWindow,
  parseCompactWhenIdleCount,
  type ProviderInstanceId,
  resolveIdleCompaction,
  type RunId,
  type ServerSettings,
  type ThreadId,
  WHILE_IDLE_COMPACTION_ID_PREFIX,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/**
 * Provider compaction policy: Claude compacts before cache expiry or after an idle wait;
 * Antigravity compacts right after a completed turn once context usage reaches `minTokens`.
 */
export type IdleCompactionPolicy =
  | {
      readonly driver: "claudeAgent";
      readonly cacheMinTokens: number;
      readonly idle: { readonly afterMs: number; readonly minTokens: number } | null;
    }
  | {
      readonly driver: "antigravity";
      readonly minTokens: number;
    };

export const DEFAULT_IDLE_COMPACTION_POLICY: IdleCompactionPolicy = {
  driver: "claudeAgent",
  cacheMinTokens: COMPACT_WHEN_IDLE_DEFAULTS.cacheTokens,
  idle: null,
};

const decodeClaudeSettings = Schema.decodeUnknownOption(ClaudeSettings);
const decodeAntigravitySettings = Schema.decodeUnknownOption(AntigravitySettings);

/** Compaction policy for a thread's provider instance, or null when auto-compaction does not apply. */
export function resolveIdleCompactionPolicy(
  settings: ServerSettings,
  instanceId: ProviderInstanceId,
): IdleCompactionPolicy | null {
  const instance = Object.hasOwn(settings.providerInstances, instanceId)
    ? settings.providerInstances[instanceId]
    : undefined;
  const driver = instance?.driver ?? instanceId;
  if (driver === "claudeAgent") {
    if (resolveIdleCompaction(settings, instanceId) !== "beforeCacheExpires") return null;
    const override = decodeClaudeSettings(instance?.config ?? {}).pipe(
      Option.map((config) => config.idleCompaction),
      Option.getOrElse(() => "default" as const),
    );
    return {
      driver: "claudeAgent",
      cacheMinTokens:
        parseCompactWhenIdleCount(
          settings.compactBeforeCacheExpiresTokens,
          COMPACT_WHEN_IDLE_MAX.tokens,
        ) ?? COMPACT_WHEN_IDLE_DEFAULTS.cacheTokens,
      idle:
        override === "default" && compactIdleChoice(settings) === "whenIdle"
          ? {
              afterMs:
                (parseCompactWhenIdleCount(
                  settings.compactWhenIdleMinutes,
                  COMPACT_WHEN_IDLE_MAX.minutes,
                ) ?? COMPACT_WHEN_IDLE_DEFAULTS.minutes) * 60_000,
              minTokens:
                parseCompactWhenIdleCount(
                  settings.compactWhenIdleTokens,
                  COMPACT_WHEN_IDLE_MAX.tokens,
                ) ?? COMPACT_WHEN_IDLE_DEFAULTS.tokens,
            }
          : null,
    };
  }
  if (driver === "antigravity") {
    const autoCompactWindow = decodeAntigravitySettings(instance?.config ?? {}).pipe(
      Option.map((config) => config.autoCompactWindow),
      Option.getOrElse(() => ""),
    );
    const minTokens = parseAntigravityAutoCompactWindow(autoCompactWindow);
    return minTokens === null ? null : { driver: "antigravity", minTokens };
  }
  return null;
}

/** When compaction should start under `policy`, or null when neither level applies. */
export function idleCompactionStart(
  policy: IdleCompactionPolicy,
  thread: {
    readonly nowMs: number;
    readonly usedTokens: number;
    readonly contextUsedTokens: number;
    /** Null when no message or answer on the thread came from a user or a bot. */
    readonly lastUserInputMs: number | null;
    /** When the cache level would start; null when the cache expiry is unknown or past. */
    readonly beforeCacheExpiresMs: number | null;
  },
): {
  readonly startMs: number;
  readonly level: Exclude<IdleCompactionLevel, "onReturn">;
} | null {
  if (policy.driver === "antigravity") {
    return thread.contextUsedTokens >= policy.minTokens
      ? { startMs: thread.nowMs, level: "autoWindow" as const }
      : null;
  }
  const cache =
    thread.usedTokens >= policy.cacheMinTokens && thread.beforeCacheExpiresMs !== null
      ? { startMs: thread.beforeCacheExpiresMs, level: "beforeCacheExpires" as const }
      : null;
  const idle =
    policy.idle !== null &&
    thread.usedTokens >= policy.idle.minTokens &&
    thread.lastUserInputMs !== null
      ? { startMs: thread.lastUserInputMs + policy.idle.afterMs, level: "whileIdle" as const }
      : null;
  if (cache === null || idle === null) return cache ?? idle;
  return idle.startMs < cache.startMs ? idle : cache;
}

/**
 * Compaction waits while a delegated task's result is on its way, because delivering the result
 * starts a run. That run checks again when it completes.
 */
export const idleCompactionHeld = (run: OrchestrationV2Run) =>
  run.delegatedCompletion?.delivery != null;

export const idleCompactionMessageId = (
  level: Exclude<IdleCompactionLevel, "onReturn">,
  threadId: ThreadId,
  runId: RunId,
) =>
  MessageId.make(
    `${
      level === "whileIdle"
        ? WHILE_IDLE_COMPACTION_ID_PREFIX
        : level === "autoWindow"
          ? AUTO_WINDOW_COMPACTION_ID_PREFIX
          : "idle-compact:"
    }${threadId}:${runId}`,
  );
