import { assert, describe, it } from "vite-plus/test";

import {
  openSwitcher,
  switcherKeyEvent,
  tapTarget,
  updateSwitcher,
  type SwitcherOpen,
} from "./recentThreadSwitcher.logic";

const keys = (n: number) => Array.from({ length: n }, (_, i) => `t${i}`);
const cold = { backwards: false, covered: false, ownCount: 0 };

function opened(order: readonly string[], options = cold): SwitcherOpen {
  const { state } = openSwitcher(order, options);
  assert.isNotNull(state);
  return state!;
}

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
    const next = updateSwitcher(state, { type: "tab", backwards: false }).state!;
    assert.equal(next.highlight, 2);
    assert.isTrue(next.shown);
    assert.equal(updateSwitcher(next, { type: "tab", backwards: false }).state!.highlight, 0);
    const first = updateSwitcher(state, { type: "tab", backwards: true }).state!;
    assert.equal(updateSwitcher(first, { type: "tab", backwards: true }).state!.highlight, 2);
  });
});

it("commits when the modifier release was missed", () => {
  const event = { key: "Tab", modifierHeld: false, shiftKey: false };
  assert.deepEqual(switcherKeyEvent(event, null), { type: "commit" });
});

it("cycles when Enter with the held modifier is bound to the next thread", () => {
  const event = { key: "Enter", modifierHeld: true, shiftKey: false };
  assert.deepEqual(switcherKeyEvent(event, "thread.recent.next"), {
    type: "tab",
    backwards: false,
  });
});
