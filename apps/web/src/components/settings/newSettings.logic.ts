import * as Schema from "effect/Schema";

import { getLocalStorageItem, writeLocalStorageValue } from "../../hooks/useLocalStorage";
import {
  ALL_TRACKABLE_SETTING_IDS,
  SETTINGS_DETAIL_PAGE_PARENTS,
  settingsForThisPlatform,
  type SettingsPath,
  type SettingsSearchItem,
} from "./settingsSearch";

export const SEEN_SETTING_IDS_STORAGE_KEY = "t3code:seen-setting-ids:v1";

export const SeenSettingIdsSchema = Schema.Array(Schema.String);
export const NullableSeenSettingIdsSchema = Schema.NullOr(SeenSettingIdsSchema);

export interface UnseenSettingsResult {
  readonly unseenIds: ReadonlySet<string>;
  readonly unseenSections: ReadonlySet<SettingsPath>;
  readonly hasAny: boolean;
}

const EMPTY_UNSEEN_IDS: ReadonlySet<string> = new Set();
const EMPTY_UNSEEN_SECTIONS: ReadonlySet<SettingsPath> = new Set();

export const EMPTY_UNSEEN_SETTINGS: UnseenSettingsResult = {
  unseenIds: EMPTY_UNSEEN_IDS,
  unseenSections: EMPTY_UNSEEN_SECTIONS,
  hasAny: false,
};

function canonicalSettingId(item: Pick<SettingsSearchItem, "id" | "targetId">): string {
  return item.targetId ?? item.id;
}

export function readSeenSettingIds(
  storageKey = SEEN_SETTING_IDS_STORAGE_KEY,
): ReadonlyArray<string> | null {
  try {
    return getLocalStorageItem(storageKey, SeenSettingIdsSchema);
  } catch {
    return null;
  }
}

/** Silently baselines all current settings on first launch so existing users are not flooded. */
export function ensureSeenSettingsBaseline(
  allTrackableIds: ReadonlyArray<string> = ALL_TRACKABLE_SETTING_IDS,
  storageKey = SEEN_SETTING_IDS_STORAGE_KEY,
): ReadonlyArray<string> {
  const existing = readSeenSettingIds(storageKey);
  if (existing !== null) return existing;
  const baseline = [...new Set(allTrackableIds)];
  writeLocalStorageValue(storageKey, baseline, baseline, SeenSettingIdsSchema, {
    keepRejected: true,
  });
  return baseline;
}

export function markSettingsSeen(
  ids: Iterable<string>,
  allTrackableIds: ReadonlyArray<string> = ALL_TRACKABLE_SETTING_IDS,
  storageKey = SEEN_SETTING_IDS_STORAGE_KEY,
): boolean {
  const incoming = [...new Set(ids)].filter((id) => id.length > 0);
  if (incoming.length === 0) return false;

  const current = readSeenSettingIds(storageKey);
  if (current === null) {
    const next = [...new Set([...allTrackableIds, ...incoming])];
    writeLocalStorageValue(storageKey, next, next, SeenSettingIdsSchema, { keepRejected: true });
    return true;
  }

  const currentSet = new Set(current);
  const missing = incoming.filter((id) => !currentSet.has(id));
  if (missing.length === 0) return false;

  const next = [...current, ...missing];
  writeLocalStorageValue(storageKey, next, next, SeenSettingIdsSchema, { keepRejected: true });
  return true;
}

export function computeUnseenSettings({
  seenIds,
  availableItems,
  visibleNavPaths,
}: {
  readonly seenIds: ReadonlyArray<string> | null;
  readonly availableItems: ReadonlyArray<SettingsSearchItem>;
  readonly visibleNavPaths?: ReadonlySet<SettingsPath>;
}): UnseenSettingsResult {
  if (seenIds === null) return EMPTY_UNSEEN_SETTINGS;

  const seenSet = new Set(seenIds);
  const unseenIds = new Set<string>();
  const unseenSections = new Set<SettingsPath>();

  for (const item of settingsForThisPlatform(availableItems)) {
    if (item.secondary) continue;
    const section = SETTINGS_DETAIL_PAGE_PARENTS[item.to] ?? item.to;
    if (visibleNavPaths && !visibleNavPaths.has(section)) continue;
    const anchorId = canonicalSettingId(item);
    if (!seenSet.has(anchorId)) {
      unseenIds.add(anchorId);
      unseenSections.add(section);
    }
  }

  if (unseenIds.size === 0) return EMPTY_UNSEEN_SETTINGS;
  return {
    unseenIds,
    unseenSections,
    hasAny: true,
  };
}
