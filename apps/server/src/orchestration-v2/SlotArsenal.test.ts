import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, ThreadId, type AgentSlotSettings } from "@t3tools/contracts";
import {
  admitAgentRun,
  freeAgentSlots,
  threadUsesAgentSlots,
  type SlotThread,
} from "./SlotArsenal.ts";

const settings = (overrides: Partial<AgentSlotSettings> = {}): AgentSlotSettings => ({
  enabled: true,
  scope: "all",
  slots: 4,
  queueLength: 2,
  staleRunMinutes: 30,
  ...overrides,
});

const thread = (relationshipToParent: "fork" | "subagent" | null): SlotThread => ({
  lineage: {
    parentThreadId: null,
    relationshipToParent,
    rootThreadId: ThreadId.make("thread:slot-test"),
  },
  delegatedFrom: undefined,
});

describe("threadUsesAgentSlots", () => {
  it("applies to every thread when the scope is all", () => {
    expect(threadUsesAgentSlots(settings(), thread(null))).toBe(true);
  });

  it("applies only to delegated threads when the scope is subagents", () => {
    const subagents = settings({ scope: "subagents" });
    expect(threadUsesAgentSlots(subagents, thread(null))).toBe(false);
    expect(threadUsesAgentSlots(subagents, thread("subagent"))).toBe(true);
    expect(
      threadUsesAgentSlots(subagents, {
        lineage: thread(null).lineage,
        delegatedFrom: {
          environmentId: EnvironmentId.make("environment:parent"),
          threadId: ThreadId.make("thread:parent"),
          title: "Parent",
        },
      }),
    ).toBe(true);
  });

  it("does nothing while disabled", () => {
    expect(threadUsesAgentSlots(settings({ enabled: false }), thread("subagent"))).toBe(false);
  });
});

describe("admitAgentRun", () => {
  const base = {
    settings: settings(),
    applies: true,
    active: 0,
    reserved: 0,
    queued: 0,
    mustQueue: false,
  };

  it("starts work while a slot is free", () => {
    expect(admitAgentRun(base)).toEqual({ action: "start" });
    expect(admitAgentRun({ ...base, active: 2, reserved: 1 })).toEqual({ action: "start" });
  });

  it("queues work when every slot is taken", () => {
    expect(admitAgentRun({ ...base, active: 4 })).toEqual({ action: "queue" });
    expect(admitAgentRun({ ...base, active: 3, reserved: 1 })).toEqual({ action: "queue" });
  });

  it("refuses work when the queue is full", () => {
    expect(admitAgentRun({ ...base, active: 4, queued: 2 })).toEqual({
      action: "refuse",
      reason: "queue-full",
    });
  });

  it("always admits a delegated completion wake, even past the queue length", () => {
    expect(admitAgentRun({ ...base, active: 4, queued: 9, mustQueue: true })).toEqual({
      action: "queue",
    });
  });

  it("ignores limits for threads outside the scope", () => {
    expect(admitAgentRun({ ...base, applies: false, active: 99, queued: 99 })).toEqual({
      action: "start",
    });
  });
});

describe("freeAgentSlots", () => {
  it("subtracts active and reserved work from the arsenal", () => {
    expect(freeAgentSlots({ settings: settings({ slots: 5 }), active: 2, reserved: 1 })).toBe(2);
  });

  it("never goes below zero and is zero while disabled", () => {
    expect(freeAgentSlots({ settings: settings(), active: 9, reserved: 2 })).toBe(0);
    expect(freeAgentSlots({ settings: settings({ enabled: false }), active: 0, reserved: 0 })).toBe(
      0,
    );
  });
});
