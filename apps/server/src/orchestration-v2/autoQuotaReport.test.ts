import { describe, expect, it } from "@effect/vitest";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { ProviderWorkflowRounds } from "@t3tools/contracts/providerWorkflow";
import * as Schema from "effect/Schema";
import { completedRounds, type Participant } from "./autoQuotaReport.ts";

const decodeRounds = Schema.decodeSync(ProviderWorkflowRounds);
const rounds = decodeRounds([
  { id: "work", participants: [{ id: "scout", maySkip: true }, { id: "builder" }] },
  {
    id: "check",
    participants: [
      { id: "critic", targets: [{ differentDriverFrom: ["scout"] }] },
      { id: "auditor", targets: [{ differentDriverFrom: ["builder"] }] },
    ],
  },
]);
const task = (participant: string, status: string, driver = "custom-a"): Participant => ({
  owner: "declaration",
  task: participant,
  run: "run",
  participant,
  rounds: null,
  driver: ProviderDriverKind.make(driver),
  selection: JSON.stringify({ instanceId: driver, model: "large" }),
  role: null,
  remote: null,
  status,
  in_flight: 0,
});

describe("completedRounds", () => {
  it("counts a round whose participants referenced a skipped participant", () => {
    const result = completedRounds(rounds, [
      task("builder", "completed", "custom-b"),
      task("critic", "completed"),
      task("auditor", "completed"),
    ]);

    expect(result).toEqual({ count: 2, uncertain: false });
  });

  it("counts a later round whose reference failed, but not the round it failed in", () => {
    const result = completedRounds(rounds, [
      task("builder", "failed", "custom-b"),
      task("critic", "completed"),
      task("auditor", "completed"),
    ]);

    expect(result).toEqual({ count: 1, uncertain: false });
  });
});
