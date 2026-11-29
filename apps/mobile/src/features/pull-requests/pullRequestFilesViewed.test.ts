import { describe, expect, it } from "vite-plus/test";
import { viewedOverlay } from "./pullRequestFilesViewed";

describe("viewedOverlay", () => {
  it("keeps a press while its write is in flight", () => {
    expect(
      viewedOverlay({ "a.ts": { viewed: true, version: 1, awaitingReadAfter: undefined } }, 3),
    ).toEqual({ "a.ts": true });
  });

  it("yields a landed press to the next completed read, even one with unchanged data", () => {
    const presses = { "a.ts": { viewed: true, version: 1, awaitingReadAfter: 3 } };
    expect(viewedOverlay(presses, 3)).toEqual({ "a.ts": true });
    expect(viewedOverlay(presses, 4)).toEqual({});
  });

  it("has no press for paths named after Object members", () => {
    const overlay = viewedOverlay({}, 0);
    expect(overlay["constructor"]).toBeUndefined();
    expect(overlay["__proto__"]).toBeUndefined();
  });

  it("keeps true and false presses for paths named after Object members", () => {
    for (const viewed of [true, false]) {
      const press = { viewed, version: 1, awaitingReadAfter: undefined };
      const overlay = viewedOverlay(
        Object.fromEntries([
          ["constructor", press],
          ["__proto__", press],
        ]),
        0,
      );
      expect(overlay["constructor"]).toBe(viewed);
      expect(overlay["__proto__"]).toBe(viewed);
    }
  });
});
