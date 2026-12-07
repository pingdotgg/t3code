import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({ Platform: { OS: "ios", Version: "26.0" } }));
vi.mock("expo-glass-effect", () => ({ isGlassEffectAPIAvailable: () => true }));

const {
  HALO_USAGE_LIMITS_SHEET_ROUTE,
  openUsageLimitsQuickSheet,
  subscribeUsageLimitsSheetOpening,
  usageLimitsSheetScrollProps,
} = await import("./usageLimitsQuickSheet.halo");

describe("HALO_USAGE_LIMITS_SHEET_ROUTE", () => {
  it("presents one full-height detent that the grabber or a swipe dismisses", () => {
    expect(HALO_USAGE_LIMITS_SHEET_ROUTE).toMatchObject({
      presentation: "formSheet",
      sheetAllowedDetents: [1],
      sheetGrabberVisible: true,
      gestureEnabled: true,
    });
  });
});

describe("openUsageLimitsQuickSheet", () => {
  it("signals listeners before navigating and stops after unsubscribing", () => {
    const calls: string[] = [];
    const unsubscribe = subscribeUsageLimitsSheetOpening(() => calls.push("opening"));
    const navigation = {
      getState: () => ({ index: 0, routes: [{ name: "Thread" }] }),
      navigate: (name: string) => calls.push(`navigate:${name}`),
    };

    openUsageLimitsQuickSheet(navigation);
    expect(calls).toEqual(["opening", "navigate:ThreadUsageLimits"]);

    unsubscribe();
    calls.length = 0;
    openUsageLimitsQuickSheet(navigation);
    expect(calls).toEqual(["navigate:ThreadUsageLimits"]);
  });

  it("does nothing when the sheet is already on top", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeUsageLimitsSheetOpening(listener);
    const navigate = vi.fn();

    openUsageLimitsQuickSheet({
      getState: () => ({ index: 1, routes: [{ name: "Thread" }, { name: "ThreadUsageLimits" }] }),
      navigate,
    });

    expect(listener).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    unsubscribe();
  });
});

describe("usageLimitsSheetScrollProps", () => {
  it("turns off bounce on iOS and nests scrolling on Android", () => {
    expect(usageLimitsSheetScrollProps("ios")).toEqual({
      alwaysBounceVertical: false,
      nestedScrollEnabled: false,
    });
    expect(usageLimitsSheetScrollProps("android")).toEqual({ nestedScrollEnabled: true });
  });
});
