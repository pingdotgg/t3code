import type { JiraAgentSessionLink, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { indexJiraAgentSessions } from "./atoms.ts";

const link = (patch: Partial<JiraAgentSessionLink>): JiraAgentSessionLink => ({
  sessionId: "s1",
  accountId: null,
  issueKey: "ENG-1",
  url: "https://acme.atlassian.net/browse/ENG-1",
  kind: "thread",
  threadId: null,
  pipelineRunId: null,
  state: "working",
  startedBy: "comment",
  updatedAt: "2026-01-01T00:00:00.000Z" as JiraAgentSessionLink["updatedAt"],
  ...patch,
});

describe("jira agent session index", () => {
  it("keeps the most recently updated session per thread", () => {
    const threadId = "t1" as ThreadId;
    const index = indexJiraAgentSessions([
      link({ sessionId: "new", threadId, updatedAt: "2026-02-01T00:00:00.000Z" as never }),
      link({ sessionId: "old", threadId }),
    ]);
    expect(index.byThreadId.get(threadId)?.sessionId).toBe("new");
  });

  it("indexes pipeline runs separately", () => {
    const index = indexJiraAgentSessions([
      link({ sessionId: "p", kind: "pipeline", pipelineRunId: "r1" as never }),
    ]);
    expect(index.byPipelineRunId.get("r1" as never)?.sessionId).toBe("p");
    expect(index.byThreadId.size).toBe(0);
  });
});
