import { describe, expect, it } from "@effect/vitest";
import { Atom, AtomRegistry } from "effect/reactivity";

import { releaseIdleAtoms } from "./runtime.ts";

const IDLE_TTL_MS = 5 * 60_000;

// The registry checks an unmounted node for removal on a later task, which starts its idle timer.
// Holding those tasks lets a test run them at a known point.
function makeRegistry() {
  const tasks: Array<() => void> = [];
  const registry = AtomRegistry.make({
    scheduleTask: (task) => {
      tasks.push(task);
      return () => undefined;
    },
  });
  const runTasks = () => {
    for (let task = tasks.shift(); task !== undefined; task = tasks.shift()) task();
  };
  return { registry, runTasks };
}

describe("releaseIdleAtoms", () => {
  it("drops idle atoms and keeps mounted and keep-alive ones", () => {
    const { registry, runTasks } = makeRegistry();
    const idle = Atom.make(() => ({ rows: ["closed thread"] })).pipe(Atom.setIdleTTL(IDLE_TTL_MS));
    const mounted = Atom.make(() => ({ rows: ["open thread"] })).pipe(Atom.setIdleTTL(IDLE_TTL_MS));
    const kept = Atom.make(() => ({ drafts: ["draft"] })).pipe(Atom.keepAlive);

    registry.mount(idle)();
    registry.mount(mounted);
    registry.get(kept);
    runTasks();
    expect(registry.getNodes().has(idle)).toBe(true);

    expect(releaseIdleAtoms(registry)).toBe(1);
    expect(registry.getNodes().has(idle)).toBe(false);
    expect(registry.getNodes().has(mounted)).toBe(true);
    expect(registry.getNodes().has(kept)).toBe(true);
    registry.dispose();
  });

  it("drops a cache that outlives the derived atom reading it", () => {
    const { registry, runTasks } = makeRegistry();
    const resume = Atom.make(() => ({ snapshot: "rows" })).pipe(Atom.setIdleTTL(IDLE_TTL_MS));
    const state = Atom.make((get) => get(resume).snapshot).pipe(Atom.setIdleTTL(0));

    registry.mount(state)();
    runTasks();
    expect(registry.getNodes().has(state)).toBe(false);
    expect(registry.getNodes().has(resume)).toBe(true);

    releaseIdleAtoms(registry);
    expect(registry.getNodes().has(resume)).toBe(false);
    // The next read rebuilds it.
    expect(registry.get(state)).toBe("rows");
    registry.dispose();
  });
});
