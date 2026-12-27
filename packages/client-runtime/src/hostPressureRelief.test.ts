import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { CALM_HOST_PRESSURE, type HostPressure } from "@t3tools/contracts/resourceTelemetry";
import { describe, expect, it } from "vite-plus/test";

import { hostPressureMoveRequest } from "./hostPressureRelief.ts";
import type { EnvironmentThreadShell } from "./state/models.ts";

const studio = EnvironmentId.make("studio");
const tower = EnvironmentId.make("tower");
const attic = EnvironmentId.make("attic");
const threadId = ThreadId.make("thread-1");

const working = {
  environmentId: studio,
  id: threadId,
  archivedAt: null,
  handoff: null,
  source: {},
  runtime: { status: "running" },
  latestRun: { status: "running" },
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  lineage: { relationshipToParent: null },
  delegatedFrom: null,
  workflowRun: null,
};
const strained: HostPressure = {
  ...CALM_HOST_PRESSURE,
  memory: "severe",
  heaviestAgents: [{ threadId, agent: "claude", memoryBytes: 6 * 1024 ** 3, cpuCores: 2 }],
};
const machine = (label: string) =>
  ({ environment: { label, capabilities: { peerLinks: true, hostPressure: true } } }) as never;

const request = (
  options: {
    readonly thread?: object;
    readonly readOnly?: EnvironmentId;
    readonly pressures?: ReadonlyArray<readonly [EnvironmentId, HostPressure]>;
  } = {},
) => {
  const pressures = new Map([[studio, strained], ...(options.pressures ?? [])]);
  return hostPressureMoveRequest({
    thread: { ...working, ...options.thread } as unknown as EnvironmentThreadShell,
    configs: new Map([
      [studio, machine("Studio")],
      [tower, machine("Tower")],
      [attic, machine("Attic")],
    ]),
    links: [tower, attic].map((environmentId) => ({
      environmentId,
      status: "reachable",
      access: environmentId === options.readOnly ? "read-only" : "full-access",
    })) as never,
    pressureOf: (id) => pressures.get(id),
    connectionPhase: () => "connected",
  });
};

describe("hostPressureMoveRequest", () => {
  it("names only the machines with room that take moves", () => {
    expect(request()).toContain("machines with room: Tower, Attic");
    const one = request({ pressures: [[attic, { ...CALM_HOST_PRESSURE, cpu: "elevated" }]] });
    expect(one).toContain("Start a move to Tower (tower)");
    expect(one).not.toContain("Attic");
    expect(request({ readOnly: attic })).toBe(one);
  });

  it.each([
    ["waits on an approval", { thread: { hasPendingApprovals: true } }],
    ["waits on an answer or secret", { thread: { hasPendingUserInput: true } }],
    ["works for another thread", { thread: { delegatedFrom: {} } }],
    ["was just asked, or has a follow-up queued", { thread: { latestRun: { status: "queued" } } }],
    ["is already moving", { thread: { handoff: { state: "pending" } } }],
  ])("does not message a thread that %s", (_, options) => {
    expect(request(options)).toBeNull();
  });
});
