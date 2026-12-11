import { describe, expect, it } from "vite-plus/test";

import { formatDuration } from "./usageLimitsCopy.ts";

describe("formatDuration", () => {
  it("never counts down to 0m before the moment arrives", () => {
    expect(formatDuration(30_000)).toBe("1m");
    expect(formatDuration(90_000)).toBe("1m");
    expect(formatDuration(3_600_000 + 30_000)).toBe("1h 0m");
    expect(formatDuration(-30_000)).toBe("0m");
  });
});
