import { describe, expect, it } from "vite-plus/test";

import { scrubLogTail } from "./BugReportLog.ts";

describe("scrubLogTail", () => {
  it("keeps the newest lines and scrubs each", () => {
    const raw = ["old", "a@b.com wrote", "", "new"].join("\n");
    expect(scrubLogTail(raw, 2)).toEqual(["[redacted] wrote", "new"]);
  });
});
