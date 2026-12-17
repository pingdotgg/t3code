import { describe, expect, it } from "vite-plus/test";

import { mascotMood } from "./sessionMascot.logic";

describe("mascotMood", () => {
  it("maps run status to a mood", () => {
    expect(mascotMood("running")).toBe("working");
    expect(mascotMood("completed")).toBe("done");
    expect(mascotMood("failed")).toBe("error");
  });

  it("falls back to idle", () => {
    for (const status of ["idle", "waiting", "queued", "interrupted", "cancelled", null] as const) {
      expect(mascotMood(status)).toBe("idle");
    }
  });
});
