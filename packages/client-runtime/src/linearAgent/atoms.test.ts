import type { LinearAgentSessionLink, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { indexLinearAgentSessions } from "./atoms.ts";
import { linearAgentIndicatorState, linearAgentInstallCallback } from "./presentation.ts";

const link = (patch: Partial<LinearAgentSessionLink>): LinearAgentSessionLink => ({
  sessionId: "s1",
  organizationId: "org",
  issueIdentifier: "ENG-1",
  url: "https://linear.app/x/issue/ENG-1",
  kind: "thread",
  threadId: null,
  pipelineRunId: null,
  environmentId: null,
  state: "working",
  updatedAt: "2026-01-01T00:00:00.000Z" as LinearAgentSessionLink["updatedAt"],
  ...patch,
});

describe("linear agent client helpers", () => {
  it("keeps the most recently updated session per thread", () => {
    const threadId = "t1" as ThreadId;
    const index = indexLinearAgentSessions([
      link({ sessionId: "new", threadId, updatedAt: "2026-02-01T00:00:00.000Z" as never }),
      link({ sessionId: "old", threadId }),
    ]);
    expect(index.byThreadId.get(threadId)?.sessionId).toBe("new");
  });

  it("reads an ended session as stopped and picks the loopback callback for localhost", () => {
    expect(linearAgentIndicatorState("ended")).toBe("stopped");
    expect(linearAgentInstallCallback("localhost")).toBe("loopback");
    expect(linearAgentInstallCallback("j4.example.com")).toBe("public");
  });
});
