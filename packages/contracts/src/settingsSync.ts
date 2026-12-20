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

/** Collections that support opt-in per-item sharing across environments (`item:<collection>:<id>`). */
const SYNCED_ITEM_COLLECTIONS = [
  "mcpServers",
  "providerInstances",
  "usageLimitSources",
  "defaultProjectScripts",
] as const satisfies ReadonlyArray<keyof ServerSettings>;

export type SyncedItemCollection = (typeof SYNCED_ITEM_COLLECTIONS)[number];

const SYNCED_ITEM_COLLECTION_SET: ReadonlySet<string> = new Set(SYNCED_ITEM_COLLECTIONS);

function isSyncedItemCollection(key: string): key is SyncedItemCollection {
  return SYNCED_ITEM_COLLECTION_SET.has(key);
}

const SYNCED_ITEM_PREFIX = "item:";

/** Encodes an opt-in shared infrastructure item key inside the unified replicated settings map. */
export function syncedItemEntryKey(collection: SyncedItemCollection, itemId: string): string {
  return `${SYNCED_ITEM_PREFIX}${collection}:${encodeURIComponent(itemId)}`;
}

export function parseSyncedItemEntryKey(
  rawKey: string,
): { readonly collection: SyncedItemCollection; readonly itemId: string } | null {
  if (!rawKey.startsWith(SYNCED_ITEM_PREFIX)) return null;
  const sep = rawKey.indexOf(":", SYNCED_ITEM_PREFIX.length);
  if (sep <= SYNCED_ITEM_PREFIX.length || sep >= rawKey.length - 1) return null;
  const collection = rawKey.slice(SYNCED_ITEM_PREFIX.length, sep);
  if (!isSyncedItemCollection(collection)) return null;
  try {
    const itemId = decodeURIComponent(rawKey.slice(sep + 1));
    return itemId.length > 0 && rawKey === syncedItemEntryKey(collection, itemId)
      ? { collection, itemId }
      : null;
  } catch {
    return null;
  }
}

/** Returns the item collection for either `item:<col>:<id>` or `host:<env>:item:<col>:<id>`. */
export function syncedItemCollectionForEntryKey(rawKey: string): SyncedItemCollection | null {
  const direct = parseSyncedItemEntryKey(rawKey);
  if (direct !== null) return direct.collection;
  if (rawKey.startsWith("host:")) {
    const sep = rawKey.indexOf(":", 5);
    if (sep > 5 && sep < rawKey.length - 1) {
      return parseSyncedItemEntryKey(rawKey.slice(sep + 1))?.collection ?? null;
    }
  }
  return null;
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
