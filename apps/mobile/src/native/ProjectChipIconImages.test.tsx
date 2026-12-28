import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { act } from "react";
import { createRoot } from "react-dom/client";
import Svg from "react-native-svg";
import { expect, it, vi } from "vite-plus/test";

import { ProjectChipIconRasterizer, readProjectChipImage } from "./ProjectChipIconImages";

function stubAnimationFrames() {
  let nextId = 1;
  const queued = new Map<number, FrameRequestCallback>();
  const recorded: Array<{ readonly id: number; readonly callback: FrameRequestCallback }> = [];
  const cancelled: Array<number> = [];

  const rafSpy = vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((callback) => {
    const id = nextId++;
    queued.set(id, callback);
    recorded.push({ id, callback });
    return id;
  });
  const cafSpy = vi.spyOn(globalThis, "cancelAnimationFrame").mockImplementation((id) => {
    if (typeof id === "number") {
      cancelled.push(id);
      queued.delete(id);
    }
  });

  return {
    queued,
    recorded,
    cancelled,
    flush() {
      const pending = [...queued.entries()];
      queued.clear();
      for (const [, callback] of pending) {
        callback(0);
      }
    },
    [Symbol.dispose]() {
      rafSpy.mockRestore();
      cafSpy.mockRestore();
    },
  };
}

it("cancels capture on unmount without failing the tile so a remounted root captures it", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  using frames = stubAnimationFrames();

  const mountedSvgs = new WeakSet<Svg>();
  let mountCount = 0;
  const toDataURLCalls: Array<{ readonly mounted: boolean }> = [];
  let nextBase64: string | null = null;

  using _mountSpy = vi.spyOn(Svg.prototype, "componentDidMount").mockImplementation(function (
    this: Svg,
  ) {
    mountedSvgs.add(this);
    mountCount += 1;
  });
  using _unmountSpy = vi.spyOn(Svg.prototype, "componentWillUnmount").mockImplementation(function (
    this: Svg,
  ) {
    mountedSvgs.delete(this);
  });
  using _toDataURLSpy = vi.spyOn(Svg.prototype, "toDataURL").mockImplementation(function (
    this: Svg,
    callback,
  ) {
    toDataURLCalls.push({ mounted: mountedSvgs.has(this) });
    if (nextBase64 !== null) {
      callback(nextBase64);
    }
  });

  const icon = { kind: "emoji", emoji: "🚀" } as const;
  const registry = AtomRegistry.make();
  const chipImageAtom = Atom.make((get) => readProjectChipImage(get, icon, "light"));
  const unmountAtom = registry.mount(chipImageAtom);
  const root1 = createRoot(document.createElement("div"));
  const root2 = createRoot(document.createElement("div"));

  try {
    await act(async () => {
      root1.render(<ProjectChipIconRasterizer />);
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(mountCount).toBe(1);
    expect(frames.recorded).toHaveLength(1);
    expect(toDataURLCalls).toHaveLength(0);
    expect(registry.get(chipImageAtom)).toBeNull();

    // Unmount root 1 before the scheduled frame runs (e.g. Android activity recreation).
    await act(async () => {
      root1.unmount();
    });

    const firstFrame = frames.recorded[0]!;
    expect(frames.cancelled).toContain(firstFrame.id);

    // Neither flushing pending frames nor invoking a stale callback may call toDataURL.
    frames.flush();
    firstFrame.callback(0);
    expect(toDataURLCalls).toHaveLength(0);
    expect(registry.get(chipImageAtom)).toBeNull();

    // Mounting root 2's rasterizer picks up the still-pending tile and resolves tileImageAtom.
    nextBase64 = "AQID";
    await act(async () => {
      root2.render(<ProjectChipIconRasterizer />);
    });

    expect(mountCount).toBe(2);
    expect(frames.queued.size).toBe(1);

    await act(async () => {
      frames.flush();
    });

    expect(toDataURLCalls).toEqual([{ mounted: true }]);
    expect(registry.get(chipImageAtom)).toBe("data:image/png;base64,AQID");
  } finally {
    await act(async () => {
      root2.unmount();
    });
    unmountAtom();
    registry.dispose();
  }
});
