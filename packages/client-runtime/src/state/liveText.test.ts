import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { makeLiveTextAtomFamily } from "./liveText.ts";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

function setup() {
  const listeners = new Set<() => void>();
  let active = true;
  const source = Atom.make<string | null>("");
  const liveText = makeLiveTextAtomFamily({
    isActive: () => active,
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
    listeners,
    unmount,
    stream: (text: string) => registry.set(source, text),
    setActive: (next: boolean) => {
      active = next;
      for (const listener of listeners) listener();
    },
  };
}

it("publishes the first delta at once, then the latest text once per interval", () => {
  const { seen, stream } = setup();
  stream("a");
  expect(seen).toEqual(["a"]);
  stream("ab");
  vi.advanceTimersByTime(60);
  stream("abc");
  vi.advanceTimersByTime(39);
  expect(seen).toEqual(["a"]);
  vi.advanceTimersByTime(1);
  expect(seen).toEqual(["a", "abc"]);
  expect(vi.getTimerCount()).toBe(0);
});

it("holds the text while the app is away and shows the latest as it returns", () => {
  const { seen, stream, setActive } = setup();
  stream("a");
  stream("ab");
  setActive(false);
  stream("abc");
  vi.advanceTimersByTime(60_000);
  expect(seen).toEqual(["a"]);
  setActive(true);
  expect(seen).toEqual(["a", "abc"]);
});

it("drops its timer and app listener when the row unmounts", async () => {
  const { seen, listeners, stream, unmount } = setup();
  stream("a");
  stream("ab");
  unmount();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(seen).toEqual(["a"]);
  expect(listeners.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});
