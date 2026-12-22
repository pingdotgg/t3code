import { ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { agentTaskText, resolveAgentRole } from "./agentTree.logic";
import { selectAgentTreeSpawners } from "./agentTree.state";

const role = (title: string, prompt = "", spawnedAgents = false) =>
  resolveAgentRole({ title, prompt, spawnedAgents });

it("prefers the delegated role, then spawning, then the first role the title names", () => {
  const review = "Act as the review sub-agent for this task.\n\nFix nothing.";
  expect(role("Fix the parser", review, true)).toBe("reviewer");
  expect(role("Pilot 6", "", true)).toBe("orchestrator");
  expect(role("Fix review comments")).toBe("worker");
  expect(role(agentTaskText("/root/wind_review"))).toBe("reviewer");
  expect(role("Batch warning regression tests")).toBe("tester");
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
