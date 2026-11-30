import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";
import { DEFAULT_TV_PREFERENCES, TvPreferencesSchema } from "./tvPreferences";

const decode = Schema.decodeUnknownSync(TvPreferencesSchema);
const encode = Schema.encodeSync(TvPreferencesSchema);

it("round-trips TV preferences without changing their selected values", () => {
  const preferences = decode({
    tvScale: 130,
    overscanSafeArea: true,
    nightDimming: 35,
    quickReplies: ["Inspect the build"],
    preferredHost: "living-room-host",
    keepScreenOn: false,
    completionSoundEnabled: false,
    screensaverIdleMinutes: 0.5,
    screensaverIntervalSeconds: 30,
  });
  expect(decode(JSON.parse(JSON.stringify(encode(preferences))))).toEqual(preferences);
  expect(decode(DEFAULT_TV_PREFERENCES)).toEqual(DEFAULT_TV_PREFERENCES);
  expect(decode({ ...DEFAULT_TV_PREFERENCES, quickReplies: [] }).quickReplies).toEqual([]);
});

it("adds standby defaults without discarding legacy display settings", () => {
  expect(decode({ tvScale: 115, nightDimming: 5, overscanSafeArea: true })).toEqual({
    ...DEFAULT_TV_PREFERENCES,
    tvScale: 115,
    nightDimming: 5,
    overscanSafeArea: true,
  });
});

it("rejects unsupported settings from stored data", () => {
  expect(() => decode({ ...DEFAULT_TV_PREFERENCES, tvScale: 125 })).toThrow();
  expect(() => decode({ ...DEFAULT_TV_PREFERENCES, nightDimming: 100 })).toThrow();
  expect(() => decode({ ...DEFAULT_TV_PREFERENCES, quickReplies: [""] })).toThrow();
  expect(() => decode({ ...DEFAULT_TV_PREFERENCES, screensaverIdleMinutes: 2 })).toThrow();
  expect(() => decode({ ...DEFAULT_TV_PREFERENCES, screensaverIntervalSeconds: 2 })).toThrow();
  expect(() => decode({ ...DEFAULT_TV_PREFERENCES, keepScreenOn: "true" })).toThrow();
});
