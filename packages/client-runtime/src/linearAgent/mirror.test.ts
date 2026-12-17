import type { LinearAgentSessionLink, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { indexLinearAgentSessions } from "./atoms.ts";
import { linearAgentMirrorTargets } from "./mirror.ts";

const threadId = "t1" as ThreadId;
const issue = (key: string) => ({
  tracker: "linear" as never,
  key,
  displayKey: key,
  title: key,
  url: `https://linear.app/x/issue/${key}`,
});
const status = {
  enabled: true,
  state: "ready",
  installs: [{ organizationId: "org", status: "connected" }],
  routes: [
    { organizationId: "org", teamKey: "ENG", enabled: true, accessRemoved: false },
    { organizationId: "org", teamKey: "OPS", enabled: false, accessRemoved: false },
  ],
} as never;
const session = (state: LinearAgentSessionLink["state"]) =>
  ({
    sessionId: "s",
    organizationId: "org",
    issueIdentifier: "ENG-1",
    url: "",
    kind: "thread",
    threadId,
    pipelineRunId: null,
    state,
    updatedAt: "2026-01-01T00:00:00.000Z",
  }) as LinearAgentSessionLink;

describe("linearAgentMirrorTargets", () => {
  it("offers linked issues in enabled teams that have no live session", () => {
    const targets = linearAgentMirrorTargets({
      threadId,
      issues: [issue("ENG-1"), issue("ENG-2"), issue("OPS-3")],
      sessions: indexLinearAgentSessions([session("done")]),
      status,
    });
    expect(targets.map((target) => target.identifier)).toEqual(["ENG-2"]);
  });

  it("offers a thread again once its session ended", () => {
    const targets = linearAgentMirrorTargets({
      threadId,
      issues: [issue("ENG-1")],
      sessions: indexLinearAgentSessions([session("ended")]),
      status,
    });
    expect(targets.map((target) => target.identifier)).toEqual(["ENG-1"]);
  });

  it("offers nothing before status and sessions have loaded", () => {
    const input = { threadId, issues: [issue("ENG-1")] };
    expect(linearAgentMirrorTargets({ ...input, sessions: null, status })).toEqual([]);
    expect(
      linearAgentMirrorTargets({ ...input, sessions: indexLinearAgentSessions([]), status: null }),
    ).toEqual([]);
  });
});
