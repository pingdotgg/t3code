// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro
import { describe, expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { Swarm, SwarmPlan, SwarmError } from "@t3tools/contracts/swarm";
import * as Schema from "effect/Schema";
import { nextTask, proposePlan, reconcile, transition, usageBlocked } from "./planner.ts";

const checkedAt = "2026-01-01T00:00:00.000Z";
const provider = (id: string, driver: string): ServerProvider => ({
  instanceId: ProviderInstanceId.make(id),
  driver: ProviderDriverKind.make(driver),
  checkedAt,
  enabled: true,
  installed: true,
  auth: { status: "authenticated" },
  status: "ready",
  version: "1",
  models: [{ slug: "default", name: "Default", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
});
const providers = [provider("a", "codex"), provider("b", "codex"), provider("c", "claudeCode")];
const target = (id: string) => ({ instanceId: ProviderInstanceId.make(id), model: "default" });
const task = (id: string) => ({ title: id, prompt: "Test " + id, target: target(id) });
const propose = (plan: SwarmPlan) => proposePlan("swarm", ThreadId.make("parent"), plan, providers);
const plan = {
  title: "Migration",
  tasks: [task("a"), { ...task("b"), probe: true }],
  verifier: target("c"),
};
const read = Schema.decodeUnknownSync(Swarm);
const isPlan = Schema.is(SwarmPlan);

describe("swarm admission", () => {
  it("validates connected models and independent provider drivers before approval", () => {
    expect(propose({ ...plan, verifier: target("b") })).toBeInstanceOf(SwarmError);
    expect(propose({ ...plan, tasks: [task("missing")] })).toBeInstanceOf(SwarmError);
    expect(isPlan({ ...plan, maxConcurrentWorkers: 9 })).toBe(false);
    const proposed = read(propose({ ...plan, tasks: Array.from({ length: 6 }, () => task("a")) }));
    expect(proposed.tasks.map((t) => t.probe)).toEqual([true, true, true, false, false, false]);
    expect(proposed.maxConcurrentWorkers).toBe(4);
    expect(proposed.usageStopPercent).toBe(80);
    expect(nextTask(proposed)).toBeUndefined();
  });
  it("gates on probes through verification, pausing a rejection until manual resume", () => {
    const started = read(transition(read(propose(plan)), "start"));
    expect(nextTask(started)?.title).toBe("b");
    const checking: Swarm = {
      ...started,
      tasks: started.tasks.map((t) => (t.probe ? { ...t, state: "awaitingVerification" } : t)),
    };
    expect(nextTask({ ...checking, held: [target("c").instanceId] })).toBeUndefined();
    expect(nextTask({ ...checking, held: [target("b").instanceId] })?.title).toBe("b");
    const paused = reconcile({
      ...checking,
      tasks: checking.tasks.map((t) => (t.probe ? { ...t, state: "failed" } : t)),
    });
    expect(paused.status).toBe("paused");
    expect(nextTask(paused)).toBeUndefined();
    expect(nextTask(reconcile(read(transition(paused, "resume"))))?.title).toBe("a");
  });
  it("skips held accounts without spending extra slots and drains cancellation", () => {
    const running = read(
      transition(read(propose({ ...plan, tasks: [task("a"), task("b")] })), "start"),
    );
    expect(nextTask({ ...running, held: [target("a").instanceId] })?.title).toBe("b");
    const busy: Swarm = {
      ...running,
      maxConcurrentWorkers: 1,
      tasks: running.tasks.map((t) => (t.title === "a" ? { ...t, state: "working" } : t)),
    };
    expect(nextTask(busy)).toBeUndefined();
    const stopped = read(transition(busy, "cancel"));
    expect(stopped.status).toBe("cancelling");
    expect(stopped.tasks.map((t) => t.state)).toEqual(["working", "cancelled"]);
    expect(transition(stopped, "resume")).toBeInstanceOf(SwarmError);
  });
  it("uses the fullest unexpired window and fails closed when metering disappears", () => {
    const window = {
      id: "weekly",
      kind: "weekly" as const,
      label: "Weekly",
      usedPercent: 80,
      resetsAt: checkedAt,
    };
    const limits = { checkedAt, windows: [{ ...window, usedPercent: 25 }, window] };
    const now = Date.parse(checkedAt);
    expect(usageBlocked(limits, 80, now - 1, false)).toBe(true);
    expect(usageBlocked(limits, 80, now, false)).toBe(false);
    expect(usageBlocked(undefined, 80, now, false)).toBe(true);
    expect(usageBlocked(undefined, 80, now, true)).toBe(false);
    expect(usageBlocked({ ...limits, unavailable: { reason: "probeFailed" } }, 80, now, true)).toBe(
      true,
    );
  });
});
