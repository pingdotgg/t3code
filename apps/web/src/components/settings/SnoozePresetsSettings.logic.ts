import type { SnoozePresetSetting } from "@t3tools/contracts/settings";
import { resolveSnoozePreset } from "@t3tools/client-runtime/state/thread-settled";
import * as Equal from "effect/Equal";

/**
 * Reads a server value against the editor's writes still in flight. Matching one acknowledges
 * it and every earlier write; anything else came from elsewhere and replaces the draft.
 */
export function reconcileSnoozeDraft<T>(
  pending: ReadonlyArray<T>,
  saved: T,
): { readonly adopt: true } | { readonly adopt: false; readonly pending: ReadonlyArray<T> } {
  const acknowledged = pending.findIndex((snapshot) => Equal.equals(snapshot, saved));
  return acknowledged === -1
    ? { adopt: true }
    : { adopt: false, pending: pending.slice(acknowledged + 1) };
}

/**
 * Orders editor rows the way the menu lists them: soonest wake first, with options that
 * have no wake right now (a passed "Today") last. Ties keep their current order.
 */
export function sortSnoozeRows<K>(
  presets: ReadonlyArray<SnoozePresetSetting>,
  keys: ReadonlyArray<K>,
  now: Date,
): { readonly presets: ReadonlyArray<SnoozePresetSetting>; readonly keys: ReadonlyArray<K> } {
  const order = presets
    .map((preset, index) => ({
      index,
      wake: resolveSnoozePreset(preset, now)?.snoozedUntil ?? null,
    }))
    .toSorted((a, b) =>
      a.wake === b.wake ? 0 : a.wake === null ? 1 : b.wake === null ? -1 : a.wake < b.wake ? -1 : 1,
    );
  return {
    presets: order.map(({ index }) => presets[index]!),
    keys: order.map(({ index }) => keys[index]!),
  };
}

/**
 * Keys rows for a list that changed elsewhere: each option equal to one already shown keeps
 * that row's key, so its in-progress field state survives. The rest get fresh keys, as do
 * duplicates that lost a copy, since which row was removed (and whose draft) is unknown.
 */
export function carrySnoozeRowKeys<K>(
  current: {
    readonly presets: ReadonlyArray<SnoozePresetSetting>;
    readonly keys: ReadonlyArray<K>;
  },
  next: ReadonlyArray<SnoozePresetSetting>,
  freshKeys: (count: number) => ReadonlyArray<K>,
): ReadonlyArray<K> {
  const count = (list: ReadonlyArray<SnoozePresetSetting>, preset: SnoozePresetSetting) =>
    list.filter((candidate) => Equal.equals(candidate, preset)).length;
  const claimed = new Set<number>();
  const matches = next.map((preset) => {
    if (count(current.presets, preset) > count(next, preset)) return -1;
    const index = current.presets.findIndex(
      (candidate, at) => !claimed.has(at) && Equal.equals(candidate, preset),
    );
    if (index !== -1) claimed.add(index);
    return index;
  });
  const fresh = freshKeys(matches.filter((index) => index === -1).length);
  let used = 0;
  return matches.map((index) => (index === -1 ? fresh[used++]! : current.keys[index]!));
}
