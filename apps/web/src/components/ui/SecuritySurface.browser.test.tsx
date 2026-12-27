import { expect, it, vi } from "vite-plus/test";
import { act, fakeTimers, render } from "../../../test/render";
import { DeferredSpinner } from "./DeferredSpinner";
import { SecuritySurface } from "./SecuritySurface";
import "../../index.css";

it("isolates approval text and controls from transparent user palettes", async () => {
  await using screen = await render(
    <div
      className="dark"
      style={
        {
          "--card": "transparent",
          "--primary": "transparent",
          "--contrast-foreground": "transparent",
        } as React.CSSProperties
      }
    >
      <SecuritySurface>
        <span className="text-foreground">Approve</span>
        <button className="bg-primary">Allow</button>
      </SecuritySurface>
    </div>,
  );
  const surface = screen.container.querySelector("[data-security-surface]")!;
  expect(getComputedStyle(surface).backgroundColor).toBe("rgb(22, 29, 41)");
  expect(getComputedStyle(surface.querySelector("span")!).color).toBe("rgb(248, 250, 252)");
  expect(getComputedStyle(surface.querySelector("button")!).backgroundColor).toBe(
    "rgb(182, 210, 255)",
  );
});

it("mounts the spinner after 200ms and cancels pending mounts on unmount", async () => {
  using _timers = fakeTimers();
  await using screen = await render(<DeferredSpinner />, { router: false });
  await act(() => {
    vi.advanceTimersByTime(199);
  });
  expect(screen.container.querySelector("svg")).toBeNull();
  await act(() => {
    vi.advanceTimersByTime(1);
  });
  expect(screen.container.querySelector("svg")).not.toBeNull();
  await screen.rerender(<DeferredSpinner key="next" />);
  await screen.rerender(null);
  await act(() => {
    vi.advanceTimersByTime(201);
  });
  expect(screen.container.querySelector("svg")).toBeNull();
});
