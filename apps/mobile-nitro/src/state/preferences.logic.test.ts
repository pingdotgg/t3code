import { describe, expect, it } from "@effect/vitest";

import { decodePreferences, DEFAULT_PREFERENCES, encodePreferences } from "./preferences.logic.ts";

describe("decodePreferences", () => {
  it("defaults a missing or unreadable file", () => {
    expect(decodePreferences(undefined)).toEqual(DEFAULT_PREFERENCES);
    expect(decodePreferences("{not json")).toEqual(DEFAULT_PREFERENCES);
    expect(decodePreferences("[1,2]")).toEqual(DEFAULT_PREFERENCES);
  });

  it("keeps valid fields and defaults invalid ones", () => {
    expect(
      decodePreferences(
        JSON.stringify({
          theme: "dark",
          followUpBehavior: "later",
          projectGroupingMode: "separate",
        }),
      ),
    ).toEqual({
      ...DEFAULT_PREFERENCES,
      theme: "dark",
      followUpBehavior: "steer",
      projectGroupingMode: "separate",
    });
  });

  it("round-trips what it writes", () => {
    const preferences = {
      theme: "light",
      lightThemeId: "grove",
      darkThemeId: "ocean",
      followUpBehavior: "queue",
      composerEnterBehavior: "newline",
      projectGroupingMode: "repository_path",
    } as const;
    expect(decodePreferences(encodePreferences(preferences))).toEqual(preferences);
  });
});
