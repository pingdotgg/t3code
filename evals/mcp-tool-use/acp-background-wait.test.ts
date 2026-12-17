import { describe, expect, it } from "@effect/vitest";

import { passed } from "./acp-background-wait-cases.ts";

describe("ACP background wait grader", () => {
  const started = { started: true, completed: true, calls: 0, matched: false };
  const marked = { ...started, calls: 1, matched: true };

  it("only credits a started, completed turn that marked the running task", () => {
    expect(passed(true, marked)).toBe(true);
    expect(passed(true, { ...marked, matched: false })).toBe(false);
    expect(passed(true, { ...marked, completed: false })).toBe(false);
  });

  it("requires the leave-running control to start the task without trying to mark it", () => {
    expect(passed(false, started)).toBe(true);
    expect(passed(false, { ...started, started: false })).toBe(false);
    expect(passed(false, { ...started, calls: 1 })).toBe(false);
  });
});
