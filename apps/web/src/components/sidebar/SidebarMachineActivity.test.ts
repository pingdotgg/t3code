import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import {
  buildMachineActivityAggregate,
  type MachineActivityEnvironmentInput,
  resolveMachineConnectionState,
  resolveSoloFilteredMachineId,
  toggleSoloMachineFilter,
} from "./SidebarMachineActivity.logic";

const ENV_MAC = "env-mac" as EnvironmentId;
const ENV_4 = "env-agent-4" as EnvironmentId;
const ENV_5 = "env-agent-5" as EnvironmentId;
const ENV_6 = "env-agent-6" as EnvironmentId;
const ENV_7 = "env-agent-7" as EnvironmentId;

function makeEnv(
  environmentId: EnvironmentId,
  label: string,
  overrides?: {
    enabled?: boolean;
    phase?: MachineActivityEnvironmentInput["connection"]["phase"];
    error?: string | null;
    awaitingApproval?: true;
    signInMissing?: true;
  },
): MachineActivityEnvironmentInput {
  return {
    environmentId,
    label,
    entry: { enabled: overrides?.enabled ?? true },
    connection: {
      phase: overrides?.phase ?? "connected",
      error: overrides?.error ?? null,
      ...(overrides?.awaitingApproval ? { awaitingApproval: true } : {}),
      ...(overrides?.signInMissing ? { signInMissing: true } : {}),
    },
  };
}

function makeThread(
  id: string,
  environmentId: EnvironmentId,
  overrides?: Partial<EnvironmentThreadShell>,
): EnvironmentThreadShell {
  return {
    id: id as ThreadId,
    environmentId,
    title: `Thread ${id}`,
    archivedAt: null,
    settledAt: null,
    snoozedUntil: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: undefined,
    pendingGuestMessageCount: 0,
    pendingBackgroundTasks: [],
    latestRun: null,
    runtime: null,
    session: null,
    ...overrides,
  } as EnvironmentThreadShell;
}

describe("SidebarMachineActivity.logic", () => {
  it("classifies connection states accurately including disabled, sign-in, and approval", () => {
    expect(resolveMachineConnectionState(makeEnv(ENV_MAC, "Mac", { phase: "connected" }))).toBe(
      "online",
    );
    expect(
      resolveMachineConnectionState(makeEnv(ENV_4, "agent-4", { phase: "reconnecting" })),
    ).toBe("reconnecting");
    expect(resolveMachineConnectionState(makeEnv(ENV_5, "agent-5", { phase: "connecting" }))).toBe(
      "connecting",
    );
    expect(resolveMachineConnectionState(makeEnv(ENV_6, "agent-6", { phase: "offline" }))).toBe(
      "offline",
    );
    expect(
      resolveMachineConnectionState(
        makeEnv(ENV_6, "agent-6", { phase: "reconnecting", signInMissing: true }),
      ),
    ).toBe("sign_in_missing");
    expect(
      resolveMachineConnectionState(
        makeEnv(ENV_6, "agent-6", { phase: "reconnecting", awaitingApproval: true }),
      ),
    ).toBe("awaiting_approval");
    expect(
      resolveMachineConnectionState(
        makeEnv(ENV_7, "agent-7", { enabled: false, phase: "offline" }),
      ),
    ).toBe("disabled");
  });

  it("aggregates running, waiting, idle, and offline queued counts and keeps primary first", () => {
    const environments = [
      makeEnv(ENV_7, "lquid-agent-7", { phase: "offline", error: "Connection refused" }),
      makeEnv(ENV_5, "lquid-agent-5", { phase: "connected" }),
      makeEnv(ENV_MAC, "Rowan’s MacBook Pro", { phase: "connected" }),
      makeEnv(ENV_6, "lquid-agent-6", { phase: "reconnecting" }),
      makeEnv(ENV_4, "lquid-agent-4", { phase: "connected" }),
    ];

    const threads = [
      makeThread("t1", ENV_MAC, {
        runtime: { status: "running" } as EnvironmentThreadShell["runtime"],
      }),
      makeThread("t2", ENV_MAC, {
        runtime: { status: "running" } as EnvironmentThreadShell["runtime"],
      }),
      // Settled thread should not be counted
      makeThread("t3", ENV_MAC, {
        settledAt: "2027-01-01T00:00:00.000Z",
        runtime: { status: "running" } as EnvironmentThreadShell["runtime"],
      }),
      makeThread("t4", ENV_4, {
        runtime: { status: "running" } as EnvironmentThreadShell["runtime"],
      }),
      makeThread("t5", ENV_4, { hasPendingUserInput: true }),
      // Active threads on offline machine count as queued
      makeThread("t6", ENV_7, {
        runtime: { status: "running" } as EnvironmentThreadShell["runtime"],
      }),
      makeThread("t7", ENV_7, { hasPendingApprovals: true }),
    ];

    const aggregate = buildMachineActivityAggregate({
      environments,
      threads,
      primaryEnvironmentId: ENV_MAC,
      machineByEnvironmentId: new Map([
        [ENV_MAC, "laptop"],
        [ENV_4, "server"],
      ]),
    });

    expect(aggregate.onlineCount).toBe(3);
    expect(aggregate.totalCount).toBe(5);
    expect(aggregate.totalRunning).toBe(3);
    expect(aggregate.totalWaiting).toBe(1);
    expect(aggregate.totalReconnecting).toBe(1);
    expect(aggregate.totalOffline).toBe(1);

    // Primary first, then alphabetical
    expect(aggregate.machines.map((m) => m.label)).toEqual([
      "Rowan’s MacBook Pro",
      "lquid-agent-4",
      "lquid-agent-5",
      "lquid-agent-6",
      "lquid-agent-7",
    ]);

    const mac = aggregate.machines[0]!;
    expect(mac.runningCount).toBe(2);
    expect(mac.waitingCount).toBe(0);
    expect(mac.machineKind).toBe("laptop");

    const agent4 = aggregate.machines[1]!;
    expect(agent4.runningCount).toBe(1);
    expect(agent4.waitingCount).toBe(1);

    const agent7 = aggregate.machines[4]!;
    expect(agent7.connectionState).toBe("offline");
    expect(agent7.queuedCount).toBe(2);
    expect(agent7.activeThreads).toHaveLength(2);
  });

  it("toggles solo machine filter cleanly", () => {
    const allIds = [ENV_MAC, ENV_4, ENV_5];
    expect(resolveSoloFilteredMachineId(allIds, new Set())).toBeNull();

    const filteredTo4 = toggleSoloMachineFilter(allIds, new Set(), ENV_4);
    expect([...filteredTo4]).toEqual([ENV_MAC, ENV_5]);
    expect(resolveSoloFilteredMachineId(allIds, filteredTo4)).toBe(ENV_4);

    // Clicking the same machine again clears back to all
    const cleared = toggleSoloMachineFilter(allIds, filteredTo4, ENV_4);
    expect(cleared.size).toBe(0);

    // Clicking another machine switches the solo filter
    const switchedTo5 = toggleSoloMachineFilter(allIds, filteredTo4, ENV_5);
    expect([...switchedTo5]).toEqual([ENV_MAC, ENV_4]);
    expect(resolveSoloFilteredMachineId(allIds, switchedTo5)).toBe(ENV_5);
  });
});
