import { describe, expect, it } from "vite-plus/test";

import { scrubLogTail } from "./BugReportLog.ts";

describe("scrubLogTail", () => {
  it("keeps only the newest failed spans, summarized and scrubbed", () => {
    const ok = JSON.stringify({ name: "ok", status: { code: "0" } });
    const failed = (name: string, cause: string) =>
      JSON.stringify({
        name,
        startTimeUnixNano: "1797460413505500000",
        exit: { _tag: "Failure", cause },
      });
    const status = JSON.stringify({ name: "http", status: { code: "2", message: "502 bad" } });
    const raw = [
      failed("old", "x"),
      ok,
      failed("Store.read", "a@b.com missing\n  at x"),
      status,
      "{bad",
    ].join("\n");
    expect(scrubLogTail(raw, 2)).toEqual([
      "2026-12-16T22:33:33.505Z Store.read: [redacted] missing",
      "? http: 502 bad",
    ]);
  });

  it("redacts sensitive values", () => {
    const raw = JSON.stringify({
      name: "x",
      startTimeUnixNano: "1797460413505500000",
      exit: { _tag: "Failure", cause: "cannot open /home/secretuser/app" },
    });
    expect(scrubLogTail(raw, 5, ["/home/secretuser"])[0]).not.toContain("secretuser");
  });
});
