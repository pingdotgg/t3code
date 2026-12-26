import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it } from "vite-plus/test";

import { makeLiveTextAtomFamily } from "./liveText.ts";

it("holds streamed text while the app is not active and shows the latest as it returns", () => {
  const listeners = new Set<(active: boolean) => void>();
  const setActive = (next: boolean) => {
    for (const listener of listeners) listener(next);
  };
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
  registry.subscribe(liveText, (text) => seen.push(text));

  registry.set(source, "a");
  expect(seen).toEqual(["a"]);

  setActive(false);
  registry.set(source, "ab");
  registry.set(source, "abc");
  expect(seen).toEqual(["a"]);

  setActive(true);
  expect(seen).toEqual(["a", "abc"]);
  registry.set(source, "abcd");
  expect(seen).toEqual(["a", "abc", "abcd"]);
});
