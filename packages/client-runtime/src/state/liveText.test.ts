import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it } from "vite-plus/test";

import { makeLiveTextAtomFamily } from "./liveText.ts";

it("holds streamed text in the background and shows the latest as the app returns", () => {
  const listeners = new Set<() => void>();
  let foreground = true;
  const setForeground = (next: boolean) => {
    foreground = next;
    for (const listener of listeners) listener();
  };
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

  registry.set(source, "a");
  registry.set(source, "ab");
  expect(seen).toEqual(["a", "ab"]);

  setForeground(false);
  registry.set(source, "abc");
  registry.set(source, "abcd");
  expect(seen).toEqual(["a", "ab"]);

  setForeground(true);
  expect(seen).toEqual(["a", "ab", "abcd"]);
  registry.set(source, "abcde");
  expect(seen).toEqual(["a", "ab", "abcd", "abcde"]);
});
