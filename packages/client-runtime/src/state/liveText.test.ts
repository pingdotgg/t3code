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
  let foreground = true;
  const source = Atom.make<string | null>("");
  const liveText = makeLiveTextAtomFamily({
    isForeground: () => foreground,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  })(source);
  const registry = AtomRegistry.make();
  const seen: Array<string | null> = [];
  registry.subscribe(liveText, (text) => seen.push(text));
  return {
    seen,
    stream: (text: string) => registry.set(source, text),
    setForeground: (next: boolean) => {
      foreground = next;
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

it("holds the text in the background and shows the latest as it returns", () => {
  const { seen, stream, setForeground } = setup();
  stream("a");
  stream("ab");
  setForeground(false);
  stream("abc");
  vi.advanceTimersByTime(60_000);
  expect(seen).toEqual(["a"]);
  setForeground(true);
  expect(seen).toEqual(["a", "abc"]);
});
