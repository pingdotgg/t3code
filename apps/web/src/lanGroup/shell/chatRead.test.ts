import { describe, expect, it } from "vite-plus/test";

import { readSeqToMark } from "./chatRead";

describe("readSeqToMark", () => {
  const seen = {
    attentive: true,
    atBottom: true,
    connected: true,
    latestSeq: 9,
    readSeq: 6,
    markedSeq: 6,
  };

  it("marks the newest message only when it is on screen and the group is reachable", () => {
    expect(readSeqToMark(seen)).toBe(9);
    expect(readSeqToMark({ ...seen, atBottom: false })).toBeNull();
    expect(readSeqToMark({ ...seen, attentive: false })).toBeNull();
    expect(readSeqToMark({ ...seen, connected: false })).toBeNull();
    expect(readSeqToMark({ ...seen, readSeq: 9, markedSeq: 9 })).toBeNull();
  });

  it("sends a mark again after it failed, once the connection is back", () => {
    // In flight or done: no second mark for the same message.
    expect(readSeqToMark({ ...seen, markedSeq: 9 })).toBeNull();
    // The failed mark reset `markedSeq`; offline it waits, connected it goes out again.
    expect(readSeqToMark({ ...seen, connected: false, markedSeq: 6 })).toBeNull();
    expect(readSeqToMark({ ...seen, markedSeq: 6 })).toBe(9);
  });
});
