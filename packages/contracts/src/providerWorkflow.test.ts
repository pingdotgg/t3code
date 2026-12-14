import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import { EnvironmentId } from "./baseSchemas.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import {
  bindWorkflowParticipant,
  linkedWorkflowSeat,
  ProviderWorkflowRounds,
  waivableWorkflowParticipants,
  workflowDependents,
  workflowParticipant,
  workflowTargetRank,
} from "./providerWorkflow.ts";

const first = ProviderDriverKind.make("custom-a");
const second = ProviderDriverKind.make("custom-b");
const selection = { instanceId: ProviderInstanceId.make("local-account"), model: "large" };
const decodeRounds = Schema.decodeSync(ProviderWorkflowRounds);
const rounds = decodeRounds([
  { id: "work", participants: [{ id: "scout", maySkip: true }, { id: "builder" }] },
  {
    id: "check",
    participants: [
      {
        id: "critic",
        targets: [
          { driverKind: "custom-a", differentDriverFrom: ["scout"] },
          { driverKind: "custom-b" },
        ],
      },
      { id: "auditor", targets: [{ differentDriverFrom: ["builder"] }] },
    ],
  },
]);
const critic = workflowParticipant(rounds, "critic")!;
const auditor = workflowParticipant(rounds, "auditor")!;
const none = new Map<string, ProviderDriverKind>();

describe("bindWorkflowParticipant", () => {
  it("waives a reference to a participant that may be skipped and holds no seat", () => {
    const waivable = waivableWorkflowParticipants(rounds);

    const bound = bindWorkflowParticipant(critic, none, waivable);

    expect(workflowTargetRank(critic, first, selection, none)).toBeNull();
    expect(workflowTargetRank(bound, first, selection, none)).toBe(0);
    expect(bound.targets).toEqual([{ driverKind: "custom-a" }, { driverKind: "custom-b" }]);
  });

  it("waives a reference to a participant whose task ended, keeping an unconstrained target valid", () => {
    const waivable = waivableWorkflowParticipants(rounds, ["builder"]);

    const bound = bindWorkflowParticipant(auditor, none, waivable);

    expect(workflowTargetRank(bound, first, selection, none)).toBe(0);
    expect(() => decodeRounds([{ id: "solo", participants: [bound] }])).not.toThrow();
  });

  it("keeps waiting for a required participant that has not ended", () => {
    const bound = bindWorkflowParticipant(auditor, none, waivableWorkflowParticipants(rounds));

    expect(workflowTargetRank(bound, first, selection, none)).toBeNull();
  });

  it("keeps the reference once the waivable participant holds a seat", () => {
    const accepted = new Map([["scout", first]]);
    const bound = bindWorkflowParticipant(critic, accepted, waivableWorkflowParticipants(rounds));

    expect(workflowTargetRank(bound, first, selection, accepted)).toBe(null);
    expect(workflowTargetRank(bound, second, selection, accepted)).toBe(1);
  });
});

describe("workflowDependents", () => {
  const waivable = waivableWorkflowParticipants(rounds);
  const seated = (driver: ProviderDriverKind, chosen?: typeof selection) =>
    new Map([["critic", { driver, ...(chosen ? { selection: chosen } : {}) }]]);

  it("names a participant seated while its reference was waived, so the late joiner must differ", () => {
    expect(workflowDependents(rounds, "scout", seated(first, selection), waivable)).toEqual([
      { participant: "critic", driver: first, unknown: false },
    ]);
  });

  it("ignores a participant whose matched target does not name the joiner", () => {
    expect(workflowDependents(rounds, "scout", seated(second, selection), waivable)).toEqual([]);
  });

  it("counts a participant without a known route as unknown", () => {
    expect(workflowDependents(rounds, "scout", seated(second), waivable)).toEqual([
      { participant: "critic", driver: second, unknown: true },
    ]);
  });
});

describe("linkedWorkflowSeat", () => {
  const box = EnvironmentId.make("box");
  const criticOn = (driver: ProviderDriverKind) => new Map([["critic", { driver, selection }]]);

  it("keeps a late joiner off the driver of a participant that must stay independent of it", () => {
    const linked = linkedWorkflowSeat(rounds, "scout", criticOn(first), box);

    expect(linked?.dependents).toEqual([{ participant: "critic", driver: first, unknown: false }]);
    expect(linked?.seat.excludedDrivers).toEqual([first]);
  });

  it("excludes nothing when the accepted participant's target does not name the joiner", () => {
    const linked = linkedWorkflowSeat(rounds, "scout", criticOn(second), box);

    expect(linked?.dependents).toEqual([]);
    expect(linked?.seat.excludedDrivers).toEqual([]);
  });

  it("offers a participant whose reference ended an unrestricted choice", () => {
    const waiting = linkedWorkflowSeat(rounds, "auditor", new Map(), box);
    const released = linkedWorkflowSeat(rounds, "auditor", new Map(), box, ["builder"]);

    expect(waiting?.seat.participant.targets).toEqual([
      { differentDriverFrom: ["builder"], anyCompatible: true },
    ]);
    expect(released?.seat.participant.targets).toEqual([{ anyCompatible: true }]);
  });
});
