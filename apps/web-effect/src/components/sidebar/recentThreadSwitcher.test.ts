import { assert, describe, it } from "@effect/vitest";

import {
  openSwitcher,
  RECENT_THREAD_LIMIT,
  recentThreadList,
  switcherKeyEvent,
  tapTarget,
  updateSwitcher,
  type SwitcherOpen,
} from "./recentThreadSwitcher.ts";
const keys = (n: number) => Array.from({ length: n }, (_, i) => `t${i}`);
const cold = { backwards: false, covered: false, ownCount: 0 };

const stateOf = (result: { readonly state: SwitcherOpen | null }): SwitcherOpen => {
  if (result.state === null) throw new Error("the switcher closed");
  return result.state;
};

const opened = (order: readonly string[], options = cold) => stateOf(openSwitcher(order, options));

describe("openSwitcher", () => {
  it("taps to the previous thread, or to the covered one", () => {
    assert.strictEqual(tapTarget(keys(4), cold), "t1");
    assert.strictEqual(tapTarget(keys(3), { ...cold, backwards: true, covered: true }), "t0");
    assert.strictEqual(tapTarget(["a"], { ...cold, covered: true }), "a");
    assert.isNull(tapTarget(["a"], cold));
    assert.isNull(tapTarget([], cold));
  });

  it("goes back to the oldest of this window's visits, else to the last row", () => {
    assert.equal(opened(keys(10), { ...cold, backwards: true, ownCount: 3 }).highlight, 2);
    assert.equal(opened(keys(10), { ...cold, backwards: true, ownCount: 1 }).highlight, 9);
  });
});

describe("updateSwitcher", () => {
  it("tabs both ways with wrapping and shows the list", () => {
    const state = opened(keys(3));
    const next = stateOf(updateSwitcher(state, { type: "tab", backwards: false }));
    assert.equal(next.highlight, 2);
    assert.isTrue(next.shown);
    assert.equal(stateOf(updateSwitcher(next, { type: "tab", backwards: false })).highlight, 0);
    const first = stateOf(updateSwitcher(state, { type: "tab", backwards: true }));
    assert.equal(stateOf(updateSwitcher(first, { type: "tab", backwards: true })).highlight, 2);
  });
});

it("commits when the Ctrl release was missed", () => {
  const event = { key: "Tab", ctrlKey: false, shiftKey: false };
  assert.deepEqual(switcherKeyEvent(event, null), { type: "commit" });
});

it("cycles when Ctrl+Enter is bound to the next thread", () => {
  const event = { key: "Enter", ctrlKey: true, shiftKey: false };
  assert.deepEqual(switcherKeyEvent(event, "thread.recent.next"), {
    type: "tab",
    backwards: false,
  });
});
const candidates = (count: number) =>
  Array.from({ length: count }, (_, index) => ({ key: `f${index}`, recentUse: index }));

describe("recentThreadList", () => {
  it("leaves out visited threads that are no longer visible", () => {
    const list = recentThreadList(["c", "b", "a"], new Set(["a", "c", "f0", "f1"]), candidates(2));
    assert.deepEqual(list.keys, ["c", "a", "f1", "f0"]);
    assert.strictEqual(list.ownCount, 2);
  });

  it("fills to the limit by recentUse without duplicating visits", () => {
    const fill = [{ key: "a", recentUse: 1000 }, ...candidates(12)];
    const visible = new Set(["a", "b", ...fill.map((candidate) => candidate.key)]);
    const list = recentThreadList(["b", "a"], visible, fill);
    assert.strictEqual(list.keys.length, RECENT_THREAD_LIMIT);
    assert.deepEqual(list.keys.slice(2), ["f11", "f10", "f9", "f8", "f7", "f6", "f5", "f4"]);
  });

  it("never cuts visits and adds no fill past the limit", () => {
    const visits = Array.from({ length: 11 }, (_, index) => `v${index}`);
    const visible = new Set([...visits, "f0"]);
    const list = recentThreadList(visits, visible, candidates(1));
    assert.deepEqual(list.keys, visits);
    assert.strictEqual(list.ownCount, 11);
  });
});
