import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it } from "vite-plus/test";

import { isAppActive, mountThreadViewingFlag } from "./screenState.logic.ts";

it("keeps the initial visible flag through the registry eviction task", () => {
  const scheduled: Array<() => void> = [];
  const registry = AtomRegistry.make({
    scheduleTask: (task) => {
      scheduled.push(task);
      return () => {};
    },
  });
  const viewingAtom = Atom.make(false);

  const release = mountThreadViewingFlag(registry, viewingAtom, true);
  for (const task of scheduled.splice(0)) task();

  expect(registry.get(viewingAtom)).toBe(true);
  release();
  for (const task of scheduled.splice(0)) task();
  expect(registry.get(viewingAtom)).toBe(false);
});

it("only considers the active app state visible", () => {
  expect(isAppActive("active")).toBe(true);
  expect(isAppActive("inactive")).toBe(false);
  expect(isAppActive("background")).toBe(false);
});
