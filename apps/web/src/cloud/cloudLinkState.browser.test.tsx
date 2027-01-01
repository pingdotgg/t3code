import { describe, expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../../test/render";
import { useCloudLinkStatePoll } from "./cloudLinkState";

const INTERVAL_MS = 5_000;
// A bare hook probe; nothing here navigates.
const BARE_HOOK = { router: false } as const;

/** Overrides the page's visibility for one test: `using page = fakeVisibility("visible")`. */
function fakeVisibility(initial: DocumentVisibilityState) {
  const spy = vi.spyOn(document, "visibilityState", "get").mockReturnValue(initial);
  return {
    set: (next: DocumentVisibilityState) => {
      spy.mockReturnValue(next);
      return act(() => void document.dispatchEvent(new Event("visibilitychange")));
    },
    [Symbol.dispose]: () => spy.mockRestore(),
  };
}

const advance = (ms: number) => act(() => void vi.advanceTimersByTime(ms));

function Probe(props: {
  readonly refresh: () => void;
  readonly enabled?: boolean;
  readonly whileHidden?: boolean;
}) {
  const { refresh, ...options } = props;
  useCloudLinkStatePoll(refresh, INTERVAL_MS, options);
  return null;
}

describe("useCloudLinkStatePoll", () => {
  it("polls in view, pauses while hidden, and refreshes once on return", async () => {
    const refresh = vi.fn();
    using page = fakeVisibility("visible");
    using _timers = fakeTimers();
    await using _screen = await render(<Probe refresh={refresh} />, BARE_HOOK);
    expect(refresh).not.toHaveBeenCalled();
    await advance(INTERVAL_MS * 2);
    expect(refresh).toHaveBeenCalledTimes(2);

    await page.set("hidden");
    await advance(60_000);
    expect(refresh).toHaveBeenCalledTimes(2);

    await page.set("visible");
    expect(refresh).toHaveBeenCalledTimes(3);
    await advance(INTERVAL_MS - 1);
    expect(refresh).toHaveBeenCalledTimes(3);
    await advance(1);
    expect(refresh).toHaveBeenCalledTimes(4);
  });

  it("waits for the first view when mounted hidden", async () => {
    const refresh = vi.fn();
    using page = fakeVisibility("hidden");
    using _timers = fakeTimers();
    await using _screen = await render(<Probe refresh={refresh} />, BARE_HOOK);
    await advance(60_000);
    expect(refresh).not.toHaveBeenCalled();

    await page.set("visible");
    expect(refresh).toHaveBeenCalledTimes(1);
    await advance(INTERVAL_MS);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("ignores visibility events that arrive while already visible", async () => {
    const refresh = vi.fn();
    using page = fakeVisibility("visible");
    using _timers = fakeTimers();
    await using _screen = await render(<Probe refresh={refresh} />, BARE_HOOK);
    await page.set("visible");
    await page.set("visible");
    expect(refresh).not.toHaveBeenCalled();
    await advance(INTERVAL_MS);
    expect(refresh).toHaveBeenCalledTimes(1);

    // A leaked duplicate timer would keep firing here.
    await page.set("hidden");
    await advance(60_000);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("keeps polling hidden with whileHidden, and pauses once it turns off", async () => {
    const refresh = vi.fn();
    using page = fakeVisibility("visible");
    using _timers = fakeTimers();
    await using screen = await render(<Probe refresh={refresh} whileHidden />, BARE_HOOK);
    await page.set("hidden");
    await advance(INTERVAL_MS * 3);
    expect(refresh).toHaveBeenCalledTimes(3);

    await screen.rerender(<Probe refresh={refresh} whileHidden={false} />);
    await advance(60_000);
    expect(refresh).toHaveBeenCalledTimes(3);

    await page.set("visible");
    expect(refresh).toHaveBeenCalledTimes(4);
  });

  it("does nothing while disabled and stops on unmount", async () => {
    const refresh = vi.fn();
    using page = fakeVisibility("visible");
    using _timers = fakeTimers();
    await using screen = await render(<Probe refresh={refresh} enabled={false} />, BARE_HOOK);
    await advance(60_000);
    await page.set("hidden");
    await page.set("visible");
    expect(refresh).not.toHaveBeenCalled();

    await screen.rerender(<Probe refresh={refresh} enabled />);
    await advance(INTERVAL_MS);
    expect(refresh).toHaveBeenCalledTimes(1);

    await screen.unmount();
    await advance(60_000);
    await page.set("hidden");
    await page.set("visible");
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});
