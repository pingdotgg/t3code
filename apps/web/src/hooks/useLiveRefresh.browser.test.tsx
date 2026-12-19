import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { HiddenThreadContext } from "../components/chat/backgroundThread";
import { useEnvironmentQuery } from "../state/query";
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

function Checks({
  query,
  poll,
}: {
  query: Atom.Atom<AsyncResult.AsyncResult<string>>;
  poll: () => void;
}) {
  const { refresh } = useEnvironmentQuery(query);
  useLiveRefresh(
    () => {
      poll();
      refresh();
    },
    { key: "checks", intervalMs: 45_000 },
  );
  return null;
}

describe("useLiveRefresh", () => {
  it("defers a prepared chat's query until shown and stops polling when hidden", async () => {
    using _timers = fakeTimers({ now: 1_000_000 });
    const read = vi.fn(() => AsyncResult.success("pending"));
    const poll = vi.fn();
    const query = Atom.make(read);
    const chat = (hidden: boolean) => (
      <HiddenThreadContext value={hidden}>
        <Checks query={query} poll={poll} />
      </HiddenThreadContext>
    );
    await using screen = await render(chat(true), { router: false });
    await act(() => vi.advanceTimersByTime(45_000));
    expect(read).not.toHaveBeenCalled();
    expect(poll).not.toHaveBeenCalled();

    await screen.rerender(chat(false));
    expect(read).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTime(45_000));
    expect(poll).toHaveBeenCalledTimes(1);

    await screen.rerender(chat(true));
    await act(() => vi.advanceTimersByTime(130_000));
    expect(poll).toHaveBeenCalledTimes(1);
    await screen.rerender(chat(false));
    expect(poll).toHaveBeenCalledTimes(2);
  });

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
});
