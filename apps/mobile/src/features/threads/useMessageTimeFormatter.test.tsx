import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  platform: "ios" as "ios" | "android",
  listeners: new Set<(state: string) => void>(),
  nativeControls: {
    is24HourFormat: () => true,
  } as { is24HourFormat?: () => boolean } | null,
}));

vi.mock("expo", () => ({
  requireOptionalNativeModule: () => mocks.nativeControls,
  requireNativeModule: () => {
    if (mocks.nativeControls === null) throw new Error("native module unavailable");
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
    addEventListener: (_event: string, listener: (state: string) => void) => {
      mocks.listeners.add(listener);
      return { remove: () => mocks.listeners.delete(listener) };
    },
  },
}));

import { FormattingLocaleContext } from "../../i18n/formattingLocale";
import { useMessageTimeFormatter } from "./useMessageTimeFormatter";

const SAMPLE_NOW = new Date(2026, 0, 1, 20, 0).getTime();
const SAMPLE_ISO = new Date(2026, 0, 1, 15, 7).toISOString();

function Probe() {
  const format = useMessageTimeFormatter();
  return <span>{format(SAMPLE_ISO, SAMPLE_NOW)}</span>;
}

describe("useMessageTimeFormatter", () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    mocks.platform = "ios";
    mocks.listeners.clear();
    mocks.nativeControls = { is24HourFormat: () => true };
  });

  it.each(["ios", "android"] as const)(
    "follows the system 24-hour preference on %s and updates on foreground resume",
    (platform) => {
      mocks.platform = platform;
      let is24Hour = true;
      mocks.nativeControls = { is24HourFormat: () => is24Hour };

      const container = document.createElement("div");
      const root = createRoot(container);
      using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };

      act(() =>
        root.render(
          <FormattingLocaleContext value="en-US">
            <Probe />
          </FormattingLocaleContext>,
        ),
      );
      expect(container.textContent).toBe("15:07");

      is24Hour = false;
      act(() => {
        for (const listener of mocks.listeners) listener("active");
      });
      expect(container.textContent).toMatch(/^3:07\spm$/i);
    },
  );

  it("falls back to the locale hour cycle when native clock detection is unavailable", () => {
    mocks.nativeControls = {};

    const container = document.createElement("div");
    const root = createRoot(container);
    using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };

    act(() =>
      root.render(
        <FormattingLocaleContext value="en-US">
          <Probe />
        </FormattingLocaleContext>,
      ),
    );
    expect(container.textContent).toMatch(/^3:07\spm$/i);
  });
});
