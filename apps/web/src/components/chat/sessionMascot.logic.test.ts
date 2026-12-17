import { describe, expect, it } from "vite-plus/test";

import { mascotMood } from "./sessionMascot.logic";

describe("mascotMood", () => {
  it("maps run status to a mood", () => {
    for (const status of ["preparing", "queued", "starting", "running"] as const) {
      expect(mascotMood(status)).toBe("working");
    }
    expect(mascotMood("completed")).toBe("done");
    expect(mascotMood("failed")).toBe("error");
  });

  it("falls back to idle", () => {
    for (const status of [
      "idle",
      "waiting",
      "interrupted",
      "cancelled",
      "rolled_back",
      null,
    ] as const) {
      expect(mascotMood(status)).toBe("idle");
    }
  });
});
