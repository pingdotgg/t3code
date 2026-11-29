import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { systemHourCycle, systemHourCycleOptions } from "./hourCycle";

const mocks = vi.hoisted(() => ({
  platform: "ios" as "ios" | "android",
  listeners: new Set<(state: string) => void>(),
  hasAppStateListener: true,
  useOptionalNativeModule: true,
  nativeControls: {
    is24HourFormat: () => true,
  } as { is24HourFormat?: () => boolean } | null,
  requireThrows: false,
}));

vi.mock("expo", () => ({
  get requireOptionalNativeModule() {
    if (!mocks.useOptionalNativeModule) return undefined;
    return () => {
      if (mocks.requireThrows) throw new Error("native module unavailable");
      return mocks.nativeControls;
    };
  },
  requireNativeModule: () => {
    if (mocks.requireThrows || mocks.nativeControls === null) {
      throw new Error("native module unavailable");
    }
    return mocks.nativeControls;
  },
}));

vi.mock("react-native", () => ({
  Platform: {
    get OS() {
      return mocks.platform;
    },
  },
  AppState: {
    get addEventListener() {
      if (!mocks.hasAppStateListener) return undefined;
      return (_event: string, listener: (state: string) => void) => {
        mocks.listeners.add(listener);
        return { remove: () => mocks.listeners.delete(listener) };
      };
    },
  },
}));

import {
  getSystemUses24HourClockSnapshot,
  readSystemUses24HourClock,
  subscribeSystemUses24HourClock,
} from "./systemClock";

describe("systemHourCycle", () => {
  it("maps system 24-hour preference to an Intl hourCycle", () => {
    expect(systemHourCycle(true)).toBe("h23");
    expect(systemHourCycle(false)).toBe("h12");
    expect(systemHourCycle(undefined)).toBeUndefined();
    expect(systemHourCycleOptions(true)).toEqual({ hourCycle: "h23" });
    expect(systemHourCycleOptions(false)).toEqual({ hourCycle: "h12" });
    expect(systemHourCycleOptions(undefined)).toEqual({});
  });
});

describe("systemClock", () => {
  let unsubscribe: (() => void) | null = null;

  beforeEach(() => {
    mocks.platform = "ios";
    mocks.listeners.clear();
    mocks.hasAppStateListener = true;
    mocks.useOptionalNativeModule = true;
    mocks.requireThrows = false;
    mocks.nativeControls = { is24HourFormat: () => true };
  });

  afterEach(() => {
    unsubscribe?.();
    unsubscribe = null;
  });

  it.each(["ios", "android"] as const)(
    "reads the native 24-hour clock setting on %s and refreshes when returning to the foreground",
    (platform) => {
      mocks.platform = platform;
      let is24Hour = false;
      mocks.nativeControls = { is24HourFormat: () => is24Hour };

      expect(readSystemUses24HourClock()).toBe(false);
      const onChange = vi.fn();
      unsubscribe = subscribeSystemUses24HourClock(onChange);
      expect(getSystemUses24HourClockSnapshot()).toBe(false);
      expect(mocks.listeners.size).toBe(1);

      is24Hour = true;
      for (const listener of mocks.listeners) listener("background");
      expect(onChange).not.toHaveBeenCalled();
      expect(getSystemUses24HourClockSnapshot()).toBe(false);

      for (const listener of mocks.listeners) listener("active");
      expect(onChange).toHaveBeenCalledTimes(1);
      expect(getSystemUses24HourClockSnapshot()).toBe(true);

      unsubscribe();
      unsubscribe = null;
      expect(mocks.listeners.size).toBe(0);
    },
  );

  it("falls back to requireNativeModule when requireOptionalNativeModule is absent", () => {
    mocks.useOptionalNativeModule = false;
    mocks.nativeControls = { is24HourFormat: () => true };
    expect(readSystemUses24HourClock()).toBe(true);
  });

  it("returns undefined when the native module, method, or call is unavailable", () => {
    mocks.nativeControls = null;
    expect(readSystemUses24HourClock()).toBeUndefined();

    mocks.nativeControls = {};
    expect(readSystemUses24HourClock()).toBeUndefined();

    mocks.nativeControls = {
      is24HourFormat: () => {
        throw new Error("The app is not active.");
      },
    };
    expect(readSystemUses24HourClock()).toBeUndefined();

    mocks.requireThrows = true;
    expect(readSystemUses24HourClock()).toBeUndefined();
  });

  it("subscribes safely when AppState.addEventListener is unavailable", () => {
    mocks.hasAppStateListener = false;
    mocks.nativeControls = { is24HourFormat: () => true };
    const onChange = vi.fn();
    unsubscribe = subscribeSystemUses24HourClock(onChange);
    expect(getSystemUses24HourClockSnapshot()).toBe(true);
    expect(mocks.listeners.size).toBe(0);
  });
});
