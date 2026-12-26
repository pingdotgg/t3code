import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";

import { makeLiveTextAtomFamily } from "./liveText.ts";

function setup() {
  const listeners = new Set<(active: boolean) => void>();
  const source = Atom.make<string | null>("");
  const liveText = makeLiveTextAtomFamily({
    isActive: () => true,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  })(source);
  const registry = AtomRegistry.make();
  const seen: Array<string | null> = [];
  const unmount = registry.subscribe(liveText, (text) => seen.push(text));
  return {
    seen,
    unmount,
    append: (text: string) => registry.set(source, text),
    setActive: (next: boolean) => {
      for (const listener of listeners) listener(next);
    },
  };
}

it("publishes a burst of streamed text at most every 100ms and spaced text as it arrives", () => {
  vi.useFakeTimers({ now: 0 });
  try {
    const { seen, append, unmount } = setup();
    let text = "";
    for (let tick = 0; tick < 20; tick++) {
      vi.advanceTimersByTime(50);
      text += "x";
      append(text);
    }
    vi.advanceTimersByTime(100);
    expect(seen.length).toBeLessThanOrEqual(11);
    expect(seen.at(-1)).toBe(text);

    vi.advanceTimersByTime(400);
    append("spaced");
    expect(seen.at(-1)).toBe("spaced");
    expect(vi.getTimerCount()).toBe(0);

    append("pending");
    unmount();
    // The registry drops an unmounted atom in a task of its own.
    vi.advanceTimersByTime(1);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("holds streamed text while the app is not active and shows the latest as it returns", () => {
  vi.useFakeTimers({ now: 0 });
  try {
    const { seen, append, setActive } = setup();
    vi.advanceTimersByTime(400);
    append("a");
    expect(seen).toEqual(["a"]);

    setActive(false);
    vi.advanceTimersByTime(400);
    append("ab");
    vi.advanceTimersByTime(400);
    append("abc");
    expect(seen).toEqual(["a"]);

    setActive(true);
    expect(seen).toEqual(["a", "abc"]);
  } finally {
    vi.useRealTimers();
  }
});
