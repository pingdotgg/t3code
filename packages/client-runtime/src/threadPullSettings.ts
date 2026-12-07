import {
  DEFAULT_SNOOZE_PRESETS,
  SnoozePresetSetting,
  type SnoozePresetSetting as SnoozePresetSettingType,
} from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { resolveSnoozePreset, snoozePresetId } from "./state/threadSettled.ts";

export const THREAD_PULL_ACTION_IDS = [
  "settle",
  "snooze",
  "archive",
  "pin",
  "new-thread",
  "back",
] as const;
export const ThreadPullActionId = Schema.Literals(THREAD_PULL_ACTION_IDS);
export type ThreadPullActionId = typeof ThreadPullActionId.Type;

export const ThreadPullSlot = Schema.NullOr(ThreadPullActionId);
export type ThreadPullSlot = typeof ThreadPullSlot.Type;

export const THREAD_PULL_DIRECTIONS = ["left", "up", "right"] as const;
export type ThreadPullDirection = (typeof THREAD_PULL_DIRECTIONS)[number];

export const THREAD_PULL_DEFAULT_INDEX = THREAD_PULL_DIRECTIONS.indexOf("up");

const DEFAULT_THREAD_PULL_SNOOZE: SnoozePresetSettingType = {
  kind: "at",
  day: "tomorrow",
  time: "09:00",
};

export const ThreadPullSettings = Schema.Struct({
  left: ThreadPullSlot.pipe(Schema.withDecodingDefault(Effect.succeed("settle" as const))),
  up: ThreadPullSlot.pipe(Schema.withDecodingDefault(Effect.succeed("new-thread" as const))),
  right: ThreadPullSlot.pipe(Schema.withDecodingDefault(Effect.succeed("snooze" as const))),
  snooze: SnoozePresetSetting.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_THREAD_PULL_SNOOZE)),
  ),
});
export type ThreadPullSettings = typeof ThreadPullSettings.Type;

export const DEFAULT_THREAD_PULL_SETTINGS: ThreadPullSettings = {
  left: "settle",
  up: "new-thread",
  right: "snooze",
  snooze: DEFAULT_THREAD_PULL_SNOOZE,
};

const decodeSettings = Schema.decodeUnknownOption(ThreadPullSettings);

export function decodeThreadPullSettings(value: unknown): ThreadPullSettings {
  return Option.getOrElse(decodeSettings(value ?? {}), () => DEFAULT_THREAD_PULL_SETTINGS);
}

export function threadPullSlots(settings: ThreadPullSettings): ReadonlyArray<ThreadPullSlot> {
  return THREAD_PULL_DIRECTIONS.map((direction) => settings[direction]);
}

export function hasThreadPullActions(settings: ThreadPullSettings): boolean {
  return THREAD_PULL_DIRECTIONS.some((direction) => settings[direction] !== null);
}

export function usesThreadPullSnooze(settings: ThreadPullSettings): boolean {
  return THREAD_PULL_DIRECTIONS.some((direction) => settings[direction] === "snooze");
}

export function chooseThreadPullAction(
  settings: ThreadPullSettings,
  direction: ThreadPullDirection,
  action: ThreadPullSlot,
): ThreadPullSettings {
  const next = { ...settings, [direction]: action };
  if (action === null) return next;
  for (const other of THREAD_PULL_DIRECTIONS) {
    if (other !== direction && settings[other] === action) next[other] = settings[direction];
  }
  return next;
}

const THREAD_PULL_ACTION_NAMES = {
  settle: msg({ context: "verb, thread action" })`Settle`,
  snooze: msg({ context: "verb, thread action" })`Snooze`,
  archive: msg({ context: "verb, thread action" })`Archive`,
  pin: msg({ context: "verb, thread action" })`Pin`,
  "new-thread": msg({ context: "pull action setting: starts a new thread" })`New thread`,
  back: msg({ context: "pull action setting: goes back to the thread list" })`Back to threads`,
} satisfies Record<ThreadPullActionId, unknown>;

const THREAD_PULL_NONE_NAME = msg({
  context: "pull action setting: the direction has no action",
})`None`;

export const THREAD_PULL_DIRECTION_NAMES = {
  left: msg({
    context: "pull action setting: the direction to the left of straight up",
  })`Lean left`,
  up: msg({ context: "pull action setting: the direction with no lean" })`Straight up`,
  right: msg({
    context: "pull action setting: the direction to the right of straight up",
  })`Lean right`,
} satisfies Record<ThreadPullDirection, unknown>;

export function threadPullSlotName(slot: ThreadPullSlot, resolve: M = mFallback): string {
  return resolve(slot === null ? THREAD_PULL_NONE_NAME : THREAD_PULL_ACTION_NAMES[slot]);
}

export function threadPullSummary(settings: ThreadPullSettings, resolve: M = mFallback): string {
  if (!hasThreadPullActions(settings)) {
    return resolve(msg({ context: "pull actions setting summary: every direction is None" })`Off`);
  }
  return threadPullSlots(settings)
    .map((slot) => threadPullSlotName(slot, resolve))
    .join(" · ");
}

export function threadPullSnoozeChoices(
  presets: ReadonlyArray<SnoozePresetSettingType> | undefined,
  chosen: SnoozePresetSettingType,
): ReadonlyArray<SnoozePresetSettingType> {
  const seen = new Set<string>();
  return [DEFAULT_THREAD_PULL_SNOOZE, ...(presets ?? DEFAULT_SNOOZE_PRESETS), chosen].filter(
    (setting) => {
      const id = snoozePresetId(setting);
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    },
  );
}

export function describeThreadPullSnooze(
  setting: SnoozePresetSettingType,
  now: Date,
  resolve: M = mFallback,
  formatTime?: (date: Date) => string,
) {
  const startOfDay = DateTime.toDate(DateTime.makeUnsafe(now));
  startOfDay.setHours(0, 0, 0, 0);
  const preset =
    resolveSnoozePreset(setting, now, formatTime, resolve) ??
    resolveSnoozePreset(setting, startOfDay, formatTime, resolve);
  const label = preset?.label ?? "";
  const time = preset?.whenLabel ?? "";
  return {
    id: snoozePresetId(setting),
    label,
    time: setting.kind === "after" ? undefined : time,
    summary:
      setting.kind === "after"
        ? label
        : resolve(
            msg({ context: "snooze choice: its day, then its wake time" })`${{ label }}, ${{
              time,
            }}`,
          ),
  };
}
