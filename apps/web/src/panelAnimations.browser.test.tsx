import { StrictMode } from "react";
import { expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../test/render";
import { usePanelPresence } from "./panelAnimations";

const durationMs = 200;

function Panel({
  open,
  label,
  scopeKey,
  animated = true,
}: {
  open: boolean;
  label: string;
  scopeKey: string;
  animated?: boolean;
}) {
  // oxlint-disable-next-line t3code/no-manual-memo -- Exercise callers whose inline value is allocated afresh on every render retry.
  "use no memo";
  const presence = usePanelPresence(open, { label }, animated, scopeKey, durationMs);
  return presence.present ? <div>{presence.value?.label}</div> : null;
}

function panel(open: boolean, label: string, scopeKey = "thread-a", animated = true) {
  return (
    <StrictMode>
      <Panel open={open} label={label} scopeKey={scopeKey} animated={animated} />
    </StrictMode>
  );
}

it("renders fresh panel values and retains the last open value through exit", async () => {
  // The hook consumes props only and does not need a router.
  await using screen = await render(panel(false, "Closed", "thread-a", false), {
    router: false,
    locale: false,
  });
  using _timers = fakeTimers();

  await screen.rerender(panel(true, "Opened"));
  expect(screen.container.textContent).toBe("Opened");
  await screen.rerender(panel(true, "Updated"));
  expect(screen.container.textContent).toBe("Updated");

  await screen.rerender(panel(false, "Closing"));
  expect(screen.container.textContent).toBe("Updated");
  await act(() => vi.advanceTimersByTime(durationMs / 2));

  await screen.rerender(panel(true, "Reopened"));
  await screen.rerender(panel(false, "Closing again"));
  await act(() => vi.advanceTimersByTime(durationMs / 2));
  expect(screen.container.textContent).toBe("Reopened");
  await act(() => vi.advanceTimersByTime(durationMs / 2));
  expect(screen.container.textContent).toBe("");
});

it("hides the retained value on scope changes and when animations are disabled", async () => {
  // The scope and animation setting are passed directly to the hook.
  await using screen = await render(panel(true, "First thread"), { router: false, locale: false });

  await screen.rerender(panel(false, "Second thread", "thread-b"));
  expect(screen.container.textContent).toBe("");

  await screen.rerender(panel(true, "Second thread", "thread-b"));
  await screen.rerender(panel(false, "Closing", "thread-b", false));
  expect(screen.container.textContent).toBe("");
});
