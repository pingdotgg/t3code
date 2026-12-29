import { describe, expect, it, vi } from "vite-plus/test";

import { OwnerWindowContext } from "../lib/ownerWindow";
import { act, fakeTimers, render } from "../../test/render";
import { LIVE_REFRESH_MIN_INTERVAL_MS, useLiveRefresh } from "./useLiveRefresh";

function Probe(props: {
  readonly refresh: (() => boolean | void) | null;
  readonly viewKey: string;
  readonly enabled?: boolean;
  readonly intervalMs?: number | null;
  readonly refreshOnShow?: boolean;
}) {
  useLiveRefresh(props.refresh, {
    key: props.viewKey,
    enabled: props.enabled ?? true,
    ...(props.intervalMs !== undefined ? { intervalMs: props.intervalMs } : {}),
    ...(props.refreshOnShow !== undefined ? { refreshOnShow: props.refreshOnShow } : {}),
  });
  return null;
}

describe("useLiveRefresh", () => {
  it("with refreshOnShow, reads on every show unless it read within the floor", async () => {
    const refresh = vi.fn();
    // The first enable reads the clock.
    using _timers = fakeTimers({ now: 1_000_000 });
    const probe = (enabled: boolean) => (
      <Probe refresh={refresh} viewKey="show" enabled={enabled} refreshOnShow intervalMs={null} />
    );
    // A bare hook probe; nothing here navigates.
    await using screen = await render(probe(true), { router: false });
    expect(refresh).toHaveBeenCalledTimes(1);

    await screen.rerender(probe(false));
    await act(() => vi.advanceTimersByTime(LIVE_REFRESH_MIN_INTERVAL_MS - 1));
    await screen.rerender(probe(true));
    expect(refresh).toHaveBeenCalledTimes(1);

    await screen.rerender(probe(false));
    await act(() => vi.advanceTimersByTime(1));
    await screen.rerender(probe(true));
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("with intervalMs null, never refreshes on a timer", async () => {
    const periodic = vi.fn();
    const untimed = vi.fn();
    // The interaction clock starts when the first view mounts.
    using _timers = fakeTimers({ now: 1_000_000 });
    await using _screen = await render(
      <>
        <Probe refresh={periodic} viewKey="periodic" intervalMs={60_000} />
        <Probe refresh={untimed} viewKey="untimed" intervalMs={null} />
      </>,
      // A bare hook probe; nothing here navigates.
      { router: false },
    );

    // Past the default 5 minute interval, but inside the 6 minute idle cutoff.
    await act(() => vi.advanceTimersByTime(5.5 * 60_000));

    expect(periodic).toHaveBeenCalledTimes(5);
    expect(untimed).not.toHaveBeenCalled();
  });

  it("tracks pop-out focus, interaction, and cleanup on its owner window", async () => {
    const popout = window.open("about:blank", "", "popup,width=480,height=320");
    if (!popout) throw new Error("expected a pop-out window");
    try {
      const popoutRefresh = vi.fn();
      const mainRefresh = vi.fn();
      // The interaction clock starts when the first view mounts.
      using _timers = fakeTimers({ now: 1_000_000 });
      const probe = (showPopout: boolean) => (
        <>
          <Probe refresh={mainRefresh} viewKey="popout-main" intervalMs={null} />
          {showPopout && (
            <OwnerWindowContext value={popout}>
              <Probe refresh={popoutRefresh} viewKey="popout" />
            </OwnerWindowContext>
          )}
        </>
      );
      // A bare hook probe; nothing here navigates.
      await using screen = await render(probe(true), { router: false });

      await act(() => vi.advanceTimersByTime(LIVE_REFRESH_MIN_INTERVAL_MS));
      await act(() => void popout.dispatchEvent(new Event("focus")));
      expect(popoutRefresh).toHaveBeenCalledTimes(1);

      await act(() => vi.advanceTimersByTime(5 * 60_000 - LIVE_REFRESH_MIN_INTERVAL_MS));
      expect(popoutRefresh).toHaveBeenCalledTimes(2);
      await act(() => void popout.document.dispatchEvent(new Event("pointermove")));
      await act(() => vi.advanceTimersByTime(5 * 60_000));
      expect(popoutRefresh).toHaveBeenCalledTimes(3);

      await screen.rerender(probe(false));
      await act(() => vi.advanceTimersByTime(6 * 60_000));
      await act(() => void popout.document.dispatchEvent(new Event("pointermove")));
      await act(() => void popout.document.dispatchEvent(new Event("keydown")));
      await act(() => void popout.dispatchEvent(new Event("focus")));
      expect(popoutRefresh).toHaveBeenCalledTimes(3);
      expect(mainRefresh).not.toHaveBeenCalled();

      await act(() => void document.dispatchEvent(new Event("pointermove")));
      expect(mainRefresh).toHaveBeenCalledTimes(1);
    } finally {
      popout.close();
    }
  });
});
