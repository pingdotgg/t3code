import { act, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

vi.mock("../../lib/appState", () => ({ useAppActive: () => true }));
vi.mock("../../lib/useIsFocusedWhile", () => ({
  useIsFocusedWhile: (enabled: boolean) => enabled,
}));

import { useVisibleSecondClockValue } from "./use-visible-second-clock";

const START_MS = Date.UTC(2026, 9, 27, 12, 0);

it("re-renders a label only when the value it reads from the second tick changes", async () => {
  using _env = {
    [Symbol.dispose]: () => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    },
  };
  vi.useFakeTimers({ now: START_MS + 500 });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const rendered: number[] = [];
  function MinutesLabel() {
    const minutes = useVisibleSecondClockValue(true, (nowMs) =>
      Math.floor((nowMs - START_MS) / 60_000),
    );
    useLayoutEffect(() => {
      rendered.push(minutes);
    });
    return null;
  }

  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<MinutesLabel />));
  // One act per second so each tick gets its own chance to render.
  for (let second = 0; second < 150; second++) {
    await act(async () => vi.advanceTimersByTime(1000));
  }
  expect(rendered).toEqual([0, 1, 2]);
  act(() => root.unmount());
});
