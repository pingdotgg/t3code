import * as Schema from "effect/Schema";
import { EnvironmentId } from "./baseSchemas.ts";
import type { ServerSettings } from "./settings.ts";

/** Allowlist of user-preference keys synced across environments; every other `ServerSettings` key stays local. */
export const SYNCED_SERVER_SETTING_KEYS = [
  "providerModelPreferences",
  "storageCleanup",
  "responseStreamingMode",
  "continueThreadsAfterServerUpdate",
  "speechProjectCustomWords",
  "speechPostProcessingModelSelection",
  "defaultAutoPull",
  "defaultModelSelection",
  "fallbackModelSelection",
  "githubStarPromptDismissed",
  "sidebarAutoSettleAfterDays",
  "idleCompaction",
  "snoozeLimitedThreads",
  "autoResumeLimitedThreads",
  "snoozePresets",
  "hiddenThreadTags",
  "hideTaggedThreads",
  "threadGroupsEnabled",
  "promptSuggestionsEnabled",
  "backgroundCompactionEnabled",
  "sidebarAutoSettleKeepPullRequests",
  "sidebarAutoSettleOnMerge",
  "defaultThreadEnvMode",
  "newWorktreesStartFromOrigin",
  "worktreeSubmodules",
  "ghqCloneLayout",
  "textGenerationModelSelection",
  "threadTitleInstructions",
  "branchNamingMode",
  "branchNamePrefix",
  "branchNameInstructions",
  "removeAgentCreditsOnMerge",
  "sourceControlWritingStyle",
  "sourceControlWriterModelSelection",
  "reviewGuidesEnabled",
  "reviewGuideModelSelection",
  "reviewGuideInstructions",
  "pullRequestMergeMethod",
  "usagePriceOverrides",
  "usageModelAliases",
] as const satisfies ReadonlyArray<keyof ServerSettings>;

export type SyncedServerSettingKey = (typeof SYNCED_SERVER_SETTING_KEYS)[number];

const SYNCED_KEY_SET: ReadonlySet<string> = new Set(SYNCED_SERVER_SETTING_KEYS);

export function isSyncedServerSettingKey(key: string): key is SyncedServerSettingKey {
  return SYNCED_KEY_SET.has(key);
}

const MODEL_SELECTION_SYNCED_KEYS = [
  "defaultModelSelection",
  "fallbackModelSelection",
  "textGenerationModelSelection",
  "sourceControlWriterModelSelection",
  "reviewGuideModelSelection",
  "speechPostProcessingModelSelection",
] as const satisfies ReadonlyArray<SyncedServerSettingKey>;

export type ModelSelectionSyncedSettingKey = (typeof MODEL_SELECTION_SYNCED_KEYS)[number];

const MODEL_SELECTION_SYNCED_KEY_SET: ReadonlySet<string> = new Set(MODEL_SELECTION_SYNCED_KEYS);

export function isModelSelectionSyncedSettingKey(
  key: string,
): key is ModelSelectionSyncedSettingKey {
  return MODEL_SELECTION_SYNCED_KEY_SET.has(key);
}

/** Encodes a per-environment override key inside the unified replicated settings map. */
export function hostOverrideEntryKey(envId: EnvironmentId, key: string): string {
  return `host:${encodeURIComponent(envId)}:${key}`;
}

/**
 * Hybrid logical clock stamp ordering writes across environments without a leader.
 * `ms === 0` is reserved for pre-upgrade custom values so defaults adopt them without clobbering peers.
 */
export const SettingsSyncStamp = Schema.Struct({
  ms: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  counter: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  envId: EnvironmentId,
});
export type SettingsSyncStamp = typeof SettingsSyncStamp.Type;

export const SettingsSyncEntry = Schema.Struct({
  value: Schema.Unknown,
  stamp: SettingsSyncStamp,
  /** Tombstone marking a cleared host override (distinct from a valid `null` setting value). */
  cleared: Schema.optionalKey(Schema.Boolean),
});
export type SettingsSyncEntry = typeof SettingsSyncEntry.Type;

export const SettingsSyncEntries = Schema.Record(Schema.String, SettingsSyncEntry);
export type SettingsSyncEntries = typeof SettingsSyncEntries.Type;
