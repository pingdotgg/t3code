import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  listeners: new Set<(state: string) => void>(),
  nativeControls: {} as { is24HourFormat?: () => boolean },
}));

vi.mock("expo", () => ({ requireOptionalNativeModule: () => mocks.nativeControls }));

vi.mock("react-native", () => ({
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

function renderProbe() {
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() =>
    root.render(
      <FormattingLocaleContext value="en-US">
        <Probe />
      </FormattingLocaleContext>,
    ),
  );
  return { container, [Symbol.dispose]: () => act(() => root.unmount()) };
}

describe("useMessageTimeFormatter", () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    mocks.listeners.clear();
  });

  it("follows the system 24-hour setting and rereads it when the app returns", () => {
    let is24Hour = true;
    mocks.nativeControls = { is24HourFormat: () => is24Hour };
    using probe = renderProbe();
    expect(probe.container.textContent).toBe("15:07");

    is24Hour = false;
    act(() => {
      for (const listener of mocks.listeners) listener("active");
    });
    expect(probe.container.textContent).toMatch(/^3:07\spm$/i);
  });

  it("keeps the locale's hour cycle when the native method is missing", () => {
    mocks.nativeControls = {};
    using probe = renderProbe();
    expect(probe.container.textContent).toMatch(/^3:07\spm$/i);
  });
});
