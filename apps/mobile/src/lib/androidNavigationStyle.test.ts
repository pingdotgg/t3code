import { describe, expect, it } from "vite-plus/test";
import { canOpenPlaces, resolveAndroidNavigationStyle } from "./androidNavigationStyle";

describe("resolveAndroidNavigationStyle", () => {
  it("uses the Material rail by default in split view", () => {
    expect(resolveAndroidNavigationStyle(undefined, false)).toBe("material");
  });

  it("respects the saved split-view style and floating preview flag", () => {
    expect(resolveAndroidNavigationStyle("one-ui", false)).toBe("one-ui");
    expect(resolveAndroidNavigationStyle("material", true)).toBe("material");
    expect(resolveAndroidNavigationStyle(undefined, true)).toBe("one-ui");
  });
});

it("limits the places gesture to compact list routes, preserving Back on detail pages", () => {
  expect(canOpenPlaces(false, "Home")).toBe(true);
  expect(canOpenPlaces(false, "Settings")).toBe(true);
  expect(canOpenPlaces(true, "Home")).toBe(false);
  for (const route of ["Thread", "MessagingConversation", "BotDetail", "SettingsEnvironments"]) {
    expect(canOpenPlaces(false, route)).toBe(false);
  }
});
