import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { createContext, use } from "react";
import { useLocalStorage } from "~/hooks/useLocalStorage";

export const TV_IDLE_MINUTES = [0, 0.5, 1, 3, 5, 10] as const;
export const TV_CAROUSEL_SECONDS = [10, 15, 30] as const;
const DEFAULT_KEEP_SCREEN_ON = true;
const DEFAULT_COMPLETION_SOUND_ENABLED = true;
const DEFAULT_IDLE_MINUTES = 1;
const DEFAULT_CAROUSEL_SECONDS = 15;

const TV_WORKBENCH_LAYOUTS = ["ide", "wide-split", "split-deck"] as const;
export type TvWorkbenchLayout = (typeof TV_WORKBENCH_LAYOUTS)[number];
const DEFAULT_WORKBENCH_LAYOUT = "ide";

export const TvPreferencesSchema = Schema.Struct({
  workbenchLayout: Schema.Literals(TV_WORKBENCH_LAYOUTS).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_WORKBENCH_LAYOUT)),
  ),
  tvScale: Schema.Literals([100, 115, 130]),
  overscanSafeArea: Schema.Boolean,
  nightDimming: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 60 })),
  quickReplies: Schema.optionalKey(
    Schema.Array(Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(200))).check(
      Schema.isMaxLength(8),
    ),
  ),
  preferredHost: Schema.optionalKey(EnvironmentId),
  completionSoundEnabled: Schema.Boolean.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_COMPLETION_SOUND_ENABLED)),
  ),
  keepScreenOn: Schema.Boolean.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_KEEP_SCREEN_ON)),
  ),
  screensaverIdleMinutes: Schema.Literals(TV_IDLE_MINUTES).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_IDLE_MINUTES)),
  ),
  screensaverIntervalSeconds: Schema.Literals(TV_CAROUSEL_SECONDS).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_CAROUSEL_SECONDS)),
  ),
});
export type TvPreferences = typeof TvPreferencesSchema.Type;

export const DEFAULT_TV_PREFERENCES: TvPreferences = {
  workbenchLayout: DEFAULT_WORKBENCH_LAYOUT,
  tvScale: 100,
  overscanSafeArea: false,
  nightDimming: 0,
  completionSoundEnabled: DEFAULT_COMPLETION_SOUND_ENABLED,
  keepScreenOn: DEFAULT_KEEP_SCREEN_ON,
  screensaverIdleMinutes: DEFAULT_IDLE_MINUTES,
  screensaverIntervalSeconds: DEFAULT_CAROUSEL_SECONDS,
};

export function tvFontSize(scale: TvPreferences["tvScale"]) {
  return `calc(clamp(15px, 0.97vw, 30px) * ${scale / 100})`;
}

export function useStoredTvPreferences() {
  return useLocalStorage("t3.tv.display.v1", DEFAULT_TV_PREFERENCES, TvPreferencesSchema);
}

export const TvPreferencesContext = createContext<ReturnType<typeof useStoredTvPreferences>>([
  DEFAULT_TV_PREFERENCES,
  () => {},
]);

export function useTvPreferences() {
  return use(TvPreferencesContext);
}
