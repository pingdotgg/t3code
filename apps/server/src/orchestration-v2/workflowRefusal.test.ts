import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, NodeId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderWorkflowRounds } from "@t3tools/contracts/providerWorkflow";
import {
  acceptedWorkflowRoster,
  workflowParticipantRefusal,
  type WorkflowRosterEntry,
} from "./workflowRefusal.ts";

const codex = ProviderDriverKind.make("codex");
const claude = ProviderDriverKind.make("claudeAgent");
const rounds: ProviderWorkflowRounds = [
  {
    id: "research",
    participants: [{ id: "investigator", targets: [{ driverKind: codex, model: "gpt-large" }] }],
  },
  {
    id: "critique",
    minimumDistinctDrivers: 2,
    participants: [
      { id: "critic", role: "review", targets: [{ differentDriverFrom: ["investigator"] }] },
      { id: "second", role: "review" },
    ],
  },
];
const investigator: WorkflowRosterEntry = {
  participant: "investigator",
  taskId: "task-investigator",
  status: "running",
  driver: codex,
};
const join = (participant: string) => ({ participant, declaredBy: NodeId.make("declaration") });
const codexChoice = {
  driver: codex,
  selection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-large" },
};

describe("workflowParticipantRefusal", () => {
  it("refuses a missing declaration with its reason code", () => {
    const refusal = workflowParticipantRefusal({
      membership: join("critic"),
      rounds: undefined,
      roster: [],
      role: "review",
    });
    expect(refusal?.reason).toBe("declaration_missing");
    expect(refusal?.message).toMatch(
      /^Workflow refusal \[declaration_missing\]: Workflow declaration "declaration" does not exist in this parent thread/,
    );
  });

  it("lists the declared participants and the active roster for an unknown participant", () => {
    const refusal = workflowParticipantRefusal({
      membership: join("typo"),
      rounds,
      roster: [investigator],
      role: "general",
    });
    expect(refusal?.reason).toBe("participant_unknown");
    expect(refusal?.message).toContain("Declared participants: investigator, critic, second.");
    expect(refusal?.message).toContain(
      "Active roster: investigator=task-investigator (running, codex).",
    );
  });

  it("names both roles on a role mismatch", () => {
    const refusal = workflowParticipantRefusal({
      membership: join("critic"),
      rounds,
      roster: [],
      role: "general",
    });
    expect(refusal?.reason).toBe("role_mismatch");
    expect(refusal?.message).toContain('role "general"');
    expect(refusal?.message).toContain('takes role "review"');
  });

  it("names the task that holds a taken participant", () => {
    const refusal = workflowParticipantRefusal({
      membership: join("investigator"),
      rounds,
      roster: [investigator],
      role: "general",
    });
    expect(refusal?.reason).toBe("participant_taken");
    expect(refusal?.message).toContain(
      'Workflow participant "investigator" has already been accepted as task task-investigator (running).',
    );
  });

  it("checks no route-specific target before a route is chosen", () => {
    expect(
      workflowParticipantRefusal({
        membership: join("critic"),
        rounds,
        roster: [investigator],
        role: "review",
      }),
    ).toBeUndefined();
  });

  it("says which target field each permitted target refuses", () => {
    const refusal = workflowParticipantRefusal({
      membership: join("critic"),
      rounds,
      roster: [investigator],
      role: "review",
      choice: codexChoice,
    });
    expect(refusal?.reason).toBe("target_mismatch");
    expect(refusal?.message).toContain(
      "#1 differentDriverFrom investigator (codex) fails differentDriverFrom (chose codex)",
    );
  });

  it("names the driver a choice used when the target needs another", () => {
    const refusal = workflowParticipantRefusal({
      membership: { participant: "investigator", rounds },
      rounds,
      roster: [],
      role: "general",
      choice: { ...codexChoice, driver: claude },
    });
    expect(refusal?.message).toContain(
      "#1 driverKind codex; model gpt-large fails driverKind (chose claudeAgent)",
    );
  });

  it("refuses a local instance target for a route in another environment", () => {
    const refusal = workflowParticipantRefusal({
      membership: {
        participant: "local",
        rounds: [
          {
            id: "solo",
            participants: [
              { id: "local", targets: [{ providerInstanceId: ProviderInstanceId.make("codex") }] },
            ],
          },
        ],
      },
      rounds: [
        {
          id: "solo",
          participants: [
            { id: "local", targets: [{ providerInstanceId: ProviderInstanceId.make("codex") }] },
          ],
        },
      ],
      roster: [],
      role: "general",
      choice: { ...codexChoice, environmentId: EnvironmentId.make("box") },
    });
    expect(refusal?.message).toContain("fails environmentId (chose box)");
  });

  it("refuses a choice that leaves the round short of distinct drivers", () => {
    const refusal = workflowParticipantRefusal({
      membership: join("second"),
      rounds,
      roster: [investigator, { ...investigator, participant: "critic", taskId: "task-critic" }],
      role: "review",
      choice: codexChoice,
    });
    expect(refusal?.reason).toBe("diversity");
    expect(refusal?.message).toContain('Round "critique" needs 2 distinct drivers');
  });

  it("bounds the roster it echoes", () => {
    const roster = Array.from({ length: 20 }, (_, index) => ({
      ...investigator,
      participant: `extra-${index}`,
      taskId: `task-${index}`,
    }));
    const refusal = workflowParticipantRefusal({
      membership: join("typo"),
      rounds,
      roster,
      role: "general",
    });
    expect(refusal?.message).toContain("extra-15=task-15");
    expect(refusal?.message).not.toContain("extra-16=");
    expect(refusal?.message).toContain(", and 4 more.");
  });
});

describe("acceptedWorkflowRoster", () => {
  it("frees the participant of a failed, cancelled or interrupted task", () => {
    const member = (id: string, status: string) => ({
      id,
      status,
      driver: codex,
      workflowParticipation: { participant: id },
    });
    expect(
      acceptedWorkflowRoster([
        member("running", "running"),
        member("completed", "completed"),
        member("failed", "failed"),
        member("cancelled", "cancelled"),
        member("interrupted", "interrupted"),
        { id: "plain", status: "running", driver: codex },
      ]).map((entry) => entry.participant),
    ).toEqual(["running", "completed"]);
  });
});
