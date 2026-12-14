import { describe, expect, it } from "vite-plus/test";

import { chooseRecordingSource, mergeRecordingSourceOrder } from "./recordingSourceOrder";

describe("mergeRecordingSourceOrder", () => {
  it("keeps the remembered order and appends new sources in listing order", () => {
    expect(mergeRecordingSourceOrder(["b", "a"], ["a", "b", "c", "d"])).toEqual([
      "b",
      "a",
      "c",
      "d",
    ]);
  });

  it("drops a vanished source but keeps the current one, so a closed window is not swapped out", () => {
    expect(mergeRecordingSourceOrder(["gone", "a", "also-gone"], ["a", "b"])).toEqual([
      "gone",
      "a",
      "b",
    ]);
  });

  it("starts from the listing when nothing is remembered", () => {
    expect(mergeRecordingSourceOrder([], ["screen:1", "screen:0"])).toEqual([
      "screen:1",
      "screen:0",
    ]);
  });
});

describe("chooseRecordingSource", () => {
  const order = ["current", "t1", "t2", "t3", "t4", "t5", "l1", "l2"];

  it("swaps a preview tile with the current source, keeping the previous one in that slot", () => {
    expect(chooseRecordingSource(order, "t3", order)).toEqual([
      "t3",
      "t1",
      "t2",
      "current",
      "t4",
      "t5",
      "l1",
      "l2",
    ]);
  });

  it("moves a source picked from the list to the front", () => {
    expect(chooseRecordingSource(order, "l2", order)).toEqual([
      "l2",
      "current",
      "t1",
      "t2",
      "t3",
      "t4",
      "t5",
      "l1",
    ]);
  });

  it("drops a current source that no longer exists once another is chosen", () => {
    const available = order.filter((id) => id !== "current");
    expect(chooseRecordingSource(order, "t1", available)).toEqual([
      "t1",
      "t2",
      "t3",
      "t4",
      "t5",
      "l1",
      "l2",
    ]);
  });

  it("leaves the order alone for the current or an unknown source", () => {
    expect(chooseRecordingSource(order, "current", order)).toEqual(order);
    expect(chooseRecordingSource(order, "missing", order)).toEqual(order);
  });
});
