import { describe, expect, it } from "vite-plus/test";

import { resolveSubagentRowPresentation } from "./threadAgentsPresentation";

const base = {
  title: null,
  prompt: "Audit the timestamps",
  status: "running" as const,
  result: null,
  childThreadId: "thread-child" as never,
};

describe("resolveSubagentRowPresentation", () => {
  it("shows an idle agent as completed, but not an idle workflow member", () => {
    const idle = { ...base, status: "idle" as const };
    expect(resolveSubagentRowPresentation(idle)).toMatchObject({
      tone: "completed",
      statusLabel: "Completed",
    });
    expect(resolveSubagentRowPresentation(idle, false, undefined, true)).toMatchObject({
      tone: "stopped",
      statusLabel: "Idle",
    });
  });
});
