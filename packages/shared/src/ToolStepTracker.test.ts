import { assert, describe, it } from "@effect/vitest";

import { makeToolStepTracker } from "./ToolStepTracker.ts";

function makeTracker() {
  let nowMs = 0;
  const tracker = makeToolStepTracker({
    monotonicTimeNanosUnsafe: () => BigInt(nowMs) * 1_000_000n,
  });
  return {
    tracker,
    advance: (ms: number) => {
      nowMs += ms;
    },
  };
}

describe("ToolStepTracker", () => {
  it("puts calls issued while another is open in one step", () => {
    const { tracker } = makeTracker();
    const first = tracker.stepFor("a");
    assert.deepEqual(
      [tracker.stepFor("b"), tracker.stepFor("c"), tracker.stepFor("a")],
      [first, first, first],
    );
  });

  it("keeps a call that follows the last settled one at once in its step", () => {
    const { tracker, advance } = makeTracker();
    const first = tracker.stepFor("a");
    advance(9);
    tracker.settle("a");
    advance(5);
    const second = tracker.stepFor("b");
    advance(9);
    tracker.settle("b");
    advance(2);
    assert.deepEqual([second, tracker.stepFor("c")], [first, first]);
  });

  it("starts a new step once a model reply's time has passed since every call settled", () => {
    const { tracker, advance } = makeTracker();
    const first = tracker.stepFor("a");
    tracker.settle("a");
    advance(1_000);
    assert.notStrictEqual(tracker.stepFor("b"), first);
  });

  it("starts a new step when the model writes after every call settled", () => {
    const { tracker } = makeTracker();
    const first = tracker.stepFor("a");
    tracker.settle("a");
    tracker.noteOutput();
    assert.notStrictEqual(tracker.stepFor("b"), first);
  });

  it("ignores output written before the step's last call settled", () => {
    const { tracker } = makeTracker();
    const first = tracker.stepFor("a");
    tracker.noteOutput();
    tracker.settle("a");
    assert.strictEqual(tracker.stepFor("b"), first);
  });

  it("times the reply from the last call that settles, not from a repeated settle", () => {
    const { tracker, advance } = makeTracker();
    const first = tracker.stepFor("a");
    tracker.settle("a");
    advance(1_000);
    tracker.settle("a");
    assert.notStrictEqual(tracker.stepFor("b"), first);
  });
});
