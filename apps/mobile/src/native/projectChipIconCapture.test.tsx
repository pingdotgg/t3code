import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { act, Component, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import {
  getPendingTiles,
  rasterizeTile,
  subscribePendingTiles,
  useTileCapture,
  type PendingTile,
} from "./projectChipIconCapture";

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

class FakeSvg extends Component<{
  readonly onMount: () => void;
  readonly onToDataURL: (svg: FakeSvg, callback: (base64: string) => void) => void;
}> {
  mounted = false;

  override componentDidMount() {
    this.mounted = true;
    this.props.onMount();
  }

  override componentWillUnmount() {
    this.mounted = false;
  }

  toDataURL = (callback: (base64: string) => void) => {
    this.props.onToDataURL(this, callback);
  };

  override render() {
    return null;
  }
}

function TestTileCapture(props: {
  readonly tile: PendingTile<string>;
  readonly onMount: () => void;
  readonly onToDataURL: (svg: FakeSvg, callback: (base64: string) => void) => void;
}) {
  const svgRef = useTileCapture<FakeSvg>(props.tile, undefined);
  return <FakeSvg ref={svgRef} onMount={props.onMount} onToDataURL={props.onToDataURL} />;
}

function TestRasterizer(props: {
  readonly onMount: () => void;
  readonly onToDataURL: (svg: FakeSvg, callback: (base64: string) => void) => void;
}) {
  const pending = useSyncExternalStore(subscribePendingTiles, () => getPendingTiles<string>());
  return pending.map((tile) => (
    <TestTileCapture
      key={tile.key}
      tile={tile}
      onMount={props.onMount}
      onToDataURL={props.onToDataURL}
    />
  ));
}

it("cancels capture on unmount without failing the tile so a remounted root captures it", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  using frames = stubAnimationFrames();

  let mountCount = 0;
  const toDataURLCalls: Array<{ readonly mounted: boolean }> = [];
  let nextBase64: string | null = null;
  const onMount = () => {
    mountCount += 1;
  };
  const onToDataURL = (svg: FakeSvg, callback: (base64: string) => void) => {
    toDataURLCalls.push({ mounted: svg.mounted });
    if (nextBase64 !== null) {
      callback(nextBase64);
    }
  };

  const registry = AtomRegistry.make();
  const imageAtom = Atom.make(rasterizeTile("rocket")).pipe(Atom.setIdleTTL(60_000));
  const unmountAtom = registry.mount(imageAtom);
  const root1 = createRoot(document.createElement("div"));
  const root2 = createRoot(document.createElement("div"));

  try {
    await act(async () => {
      root1.render(<TestRasterizer onMount={onMount} onToDataURL={onToDataURL} />);
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(mountCount).toBe(1);
    expect(frames.recorded).toHaveLength(1);
    expect(toDataURLCalls).toHaveLength(0);

    // Unmount the old root before the scheduled animation frame runs (e.g. Android activity recreation).
    await act(async () => {
      root1.unmount();
    });

    const firstFrame = frames.recorded[0]!;
    expect(frames.cancelled).toContain(firstFrame.id);

    // Neither flushing pending frames nor invoking a stale callback may call toDataURL on the unmounted Svg.
    frames.flush();
    firstFrame.callback(0);
    expect(toDataURLCalls).toHaveLength(0);
    // tile.finish() was not called: the atom stays waiting instead of failing, and the tile stays queued.
    expect(AsyncResult.isFailure(registry.get(imageAtom))).toBe(false);
    expect(getPendingTiles()).toHaveLength(1);

    // Mounting the new root's rasterizer picks up the still-pending tile and completes capture cleanly.
    nextBase64 = "AQID";
    await act(async () => {
      root2.render(<TestRasterizer onMount={onMount} onToDataURL={onToDataURL} />);
    });

    expect(mountCount).toBe(2);
    expect(frames.queued.size).toBe(1);

    await act(async () => {
      frames.flush();
    });

    expect(toDataURLCalls).toEqual([{ mounted: true }]);
    expect(AsyncResult.getOrElse(registry.get(imageAtom), () => null)).toBe(
      "data:image/png;base64,AQID",
    );
    expect(getPendingTiles()).toHaveLength(0);
  } finally {
    await act(async () => {
      root2.unmount();
    });
    unmountAtom();
    registry.dispose();
  }
});

it("drops a cancelled pending tile when its atom is disposed and captures fresh on re-entry", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  using frames = stubAnimationFrames();

  let mountCount = 0;
  const onMount = () => {
    mountCount += 1;
  };
  const onToDataURL = (svg: FakeSvg, callback: (base64: string) => void) => {
    expect(svg.mounted).toBe(true);
    callback("BAUG");
  };

  const registry1 = AtomRegistry.make();
  const atom1 = Atom.make(rasterizeTile("flame")).pipe(Atom.setIdleTTL(60_000));
  const unmount1 = registry1.mount(atom1);
  const root1 = createRoot(document.createElement("div"));
  const root2 = createRoot(document.createElement("div"));
  const registry2 = AtomRegistry.make();

  try {
    await act(async () => {
      root1.render(<TestRasterizer onMount={onMount} onToDataURL={onToDataURL} />);
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(mountCount).toBe(1);
    expect(frames.recorded).toHaveLength(1);

    // Unmount before rAF, then dispose the atom (modeling idleTTL expiry after navigating away).
    await act(async () => {
      root1.unmount();
    });
    unmount1();
    registry1.dispose();

    expect(getPendingTiles()).toHaveLength(0);

    // A remounted rasterizer should not see any orphaned tile from the disposed atom.
    await act(async () => {
      root2.render(<TestRasterizer onMount={onMount} onToDataURL={onToDataURL} />);
    });
    expect(mountCount).toBe(1);
    expect(frames.queued.size).toBe(0);

    // Later opening a chat with the same project chip queues a fresh tile and resolves it.
    const atom2 = Atom.make(rasterizeTile("flame")).pipe(Atom.setIdleTTL(60_000));
    const unmount2 = registry2.mount(atom2);
    try {
      await act(async () => {
        await Promise.resolve();
      });
      expect(mountCount).toBe(2);
      await act(async () => {
        frames.flush();
      });
      expect(AsyncResult.getOrElse(registry2.get(atom2), () => null)).toBe(
        "data:image/png;base64,BAUG",
      );
      expect(getPendingTiles()).toHaveLength(0);
    } finally {
      unmount2();
    }
  } finally {
    await act(async () => {
      root2.unmount();
    });
    registry2.dispose();
  }
});
