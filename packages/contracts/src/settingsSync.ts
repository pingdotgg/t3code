import * as Schema from "effect/Schema";
import { EnvironmentId } from "./baseSchemas.ts";
import type { ServerSettings } from "./settings.ts";

/** Allowlist of user-preference keys synced across environments; every other `ServerSettings` key stays local. */
export const SYNCED_SERVER_SETTING_KEYS = [
  "responseStreamingMode",
  "continueThreadsAfterServerUpdate",
  "speechProjectCustomWords",
  "defaultAutoPull",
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
  "threadTitleInstructions",
  "branchNamingMode",
  "branchNamePrefix",
  "branchNameInstructions",
  "removeAgentCreditsOnMerge",
  "reviewGuidesEnabled",
  "reviewGuideInstructions",
  "pullRequestMergeMethod",
] as const satisfies ReadonlyArray<keyof ServerSettings>;

export type SyncedServerSettingKey = (typeof SYNCED_SERVER_SETTING_KEYS)[number];

const SYNCED_KEY_SET: ReadonlySet<string> = new Set(SYNCED_SERVER_SETTING_KEYS);

export function isSyncedServerSettingKey(key: string): key is SyncedServerSettingKey {
  return SYNCED_KEY_SET.has(key);
}

/**
 * Hybrid logical clock stamp ordering writes across environments without a leader.
 * `ms === 0` is reserved for first-enrollment custom values so defaults adopt them without clobbering peers.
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
});
export type SettingsSyncEntry = typeof SettingsSyncEntry.Type;

export const SettingsSyncEntries = Schema.Record(Schema.String, SettingsSyncEntry);
export type SettingsSyncEntries = typeof SettingsSyncEntries.Type;
