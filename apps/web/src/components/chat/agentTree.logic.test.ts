import { ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import {
  agentTaskText,
  isAgentFinished,
  isThreadWaiting,
  resolveAgentRole,
  selectAgentTreeKept,
  settledGroup,
  stripModelTag,
} from "./agentTree.logic";
import { selectAgentTreeSpawners } from "./agentTree.state";

const role = (title: string, prompt = "", spawnedAgents = false) =>
  resolveAgentRole({ title, prompt, spawnedAgents });

it("takes the text model's role over keywords, but not over the caller's", () => {
  const input = { title: "Fix it", prompt: "", spawnedAgents: false, generated: "tester" } as const;
  expect(resolveAgentRole(input)).toBe("tester");
  expect(resolveAgentRole({ ...input, prompt: "Act as the review sub-agent for this task." })).toBe(
    "reviewer",
  );
});

it("drops only a title tag that names the agent's model", () => {
  expect(stripModelTag("5.5 coal gas (Opus)", "Opus 5.5", "claude-opus-5-5")).toBe("5.5 coal gas");
  expect(stripModelTag("Review 1.2 (Neon)", "Gemini 4 Neon", "gemini-4-neon")).toBe("Review 1.2");
  expect(stripModelTag("Migrate (part 2)", "Opus 5.5", "claude-opus-5-5")).toBe("Migrate (part 2)");
});

it("prefers the delegated role, then spawning, then the first role the title names", () => {
  const review = "Act as the review sub-agent for this task.\n\nFix nothing.";
  expect(role("Fix the parser", review, true)).toBe("reviewer");
  expect(role("Pilot 6", "", true)).toBe("orchestrator");
  expect(role("Fix review comments")).toBe("worker");
  expect(role(agentTaskText("/root/wind_review"))).toBe("reviewer");
  expect(role("Batch warning regression tests")).toBe("tester");
  expect(role("Scout the auth code")).toBe("researcher");
  expect(role("Bronze Helmet Art")).toBe("worker");
  expect(agentTaskText(review)).toBe("Fix nothing.");
});

it("climbs from a nested agent to the top thread, ignoring forks and cycles", () => {
  const [top, fork, lead, leaf] = ["top", "fork", "lead", "leaf"].map((id) => ThreadId.make(id));
  const thread = (id: ThreadId, parentThreadId: ThreadId, kind: "fork" | "subagent") => ({
    id,
    lineage: { parentThreadId, relationshipToParent: kind, rootThreadId: top! },
  });
  const threads = [
    thread(fork!, top!, "fork"),
    thread(lead!, fork!, "subagent"),
    thread(leaf!, lead!, "subagent"),
  ];
  expect(selectAgentTreeSpawners(leaf!, threads)).toEqual([fork, lead]);
  expect(selectAgentTreeSpawners(top!, threads)[0]).toBe(top);
  const cycle = [thread(lead!, leaf!, "subagent"), thread(leaf!, lead!, "subagent")];
  expect(selectAgentTreeSpawners(leaf!, cycle)[0]).toBe(lead);
});

it("keeps the viewed agent, unsettled ones and their parents out of Finished", () => {
  const [top, lead, leaf, done] = ["top", "lead", "leaf", "done"].map((id) => ThreadId.make(id));
  const thread = (id: ThreadId, parentThreadId: ThreadId | null, running = false) => ({
    id,
    status: "idle" as const,
    activityRunStatus: running ? ("running" as const) : null,
    lineage: { parentThreadId, relationshipToParent: "subagent" as const, rootThreadId: top! },
  });
  const threads = [
    thread(top!, null),
    thread(lead!, top!),
    thread(leaf!, lead!, true),
    thread(done!, top!),
  ];
  expect(selectAgentTreeKept(top!, threads)).toEqual([top, leaf, lead]);
  expect(selectAgentTreeKept(done!, threads)).toContain(done);
});

it("counts completed and settled resumable agents as finished", () => {
  expect(isAgentFinished({ status: "completed", completedAt: null })).toBe(true);
  expect(isAgentFinished({ status: "idle", completedAt: "2026-01-01" })).toBe(true);
  expect(isAgentFinished({ status: "idle", completedAt: null })).toBe(false);
  expect(isAgentFinished({ status: "failed", completedAt: "2026-01-01" })).toBe(false);
  expect(settledGroup({ status: "failed", completedAt: null })).toBe("failed");
  expect(settledGroup({ status: "completed", completedAt: null })).toBe("finished");
  expect(settledGroup({ status: "running", completedAt: null })).toBe(null);
});

it("reads an agent on background work as waiting, unless it failed", () => {
  const thread = {
    status: "completed" as const,
    activityRunStatus: null,
    pendingBackgroundTasks: [{ taskId: "t", kind: "subagent" as const }],
  };
  expect(isThreadWaiting(thread)).toBe(true);
  expect(isThreadWaiting({ ...thread, status: "failed" })).toBe(false);
  expect(isThreadWaiting({ ...thread, pendingBackgroundTasks: [] })).toBe(false);
});
