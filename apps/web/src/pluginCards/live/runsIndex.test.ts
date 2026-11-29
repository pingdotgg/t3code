import {
  EnvironmentId,
  ThreadId,
  type PluginLiveState,
  type PluginRun,
  type PluginRunRole,
  type PluginRunRoleState,
} from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { runSidebarGroups } from "./runsIndex";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");
const at = "2026-11-21T09:00:00Z";

function live(overrides: Partial<PluginLiveState> = {}): PluginLiveState {
  return {
    asOf: at,
    initiatives: [],
    children: [],
    decisions: [],
    waitingThreadIds: [],
    ...overrides,
  };
}

function role(role: PluginRunRole, ...ids: string[]): PluginRunRoleState {
  const threadIds = ids.map((id) => ThreadId.make(id));
  return {
    role,
    threadId: threadIds.at(-1) ?? null,
    threadIds,
    sessionId: null,
    incarnation: threadIds.length,
    incarnations: threadIds.length,
    model: null,
    name: null,
    paneId: null,
    attachCommand: null,
  };
}

function run(slug: string, overrides: Partial<PluginRun> = {}): PluginRun {
  return {
    slug,
    dir: "/repo",
    state: "running",
    stateReason: null,
    stateAt: null,
    admission: "open",
    done: false,
    needsPersonCount: 0,
    flags: [],
    flagsAt: null,
    lastCheckIn: null,
    spend: { usd: null, ceilingUsd: null, state: "unknown", asOf: null },
    roles: { driver: role("driver"), supervisor: role("supervisor") },
    messages: [],
    updatedAt: at,
    closedAt: null,
    ...overrides,
  };
}

it.each([
  { name: "a null snapshot", state: null },
  { name: "a snapshot without a runs key", state: live() },
  { name: "an empty runs list", state: live({ runs: [] }) },
])("produces no run groups for $name", ({ state }) => {
  expect(runSidebarGroups([{ environmentId: envA, state }])).toEqual([]);
});

it("groups the current and historical threads of both roles once per run", () => {
  const pair = run("checkout", {
    roles: {
      driver: role("driver", "driver-1", "driver-1", "driver-2"),
      supervisor: role("supervisor", "supervisor-1", "supervisor-2", "supervisor-3"),
    },
  });
  const state = live({ runs: [pair] });

  expect(runSidebarGroups([{ environmentId: envA, state }])).toStrictEqual([
    {
      key: "env-a:run:checkout",
      environmentId: envA,
      slug: "checkout",
      label: "checkout",
      run: pair,
      live: state,
      driverThreadId: "driver-2",
      supervisorThreadId: "supervisor-3",
      threadIds: ["driver-1", "driver-2", "supervisor-1", "supervisor-2", "supervisor-3"],
    },
  ]);
});

it("sorts by initiative title then environment-specific key and includes unbound runs", () => {
  const stateA = live({
    runs: [run("billing"), run("checkout")],
    initiatives: [
      {
        slug: "checkout",
        title: "Account checkout",
        closed: false,
        wave: { current: 0, total: 0, partsSettled: 0, partsTotal: 0 },
        settled: { count: 0, total: 0 },
        running: 0,
        openDecisions: 0,
        spend: { usd: null, state: "unknown" },
        orchestratorThreadId: null,
        asOf: at,
        parts: [],
      },
    ],
  });
  const stateB = live({ ...stateA, runs: [run("checkout")] });
  const groups = runSidebarGroups([
    { environmentId: envB, state: stateB },
    { environmentId: envA, state: stateA },
  ]);

  expect(
    groups.map(({ key, label, driverThreadId, supervisorThreadId, threadIds }) => [
      key,
      label,
      driverThreadId,
      supervisorThreadId,
      threadIds,
    ]),
  ).toEqual([
    ["env-a:run:checkout", "Account checkout", null, null, []],
    ["env-b:run:checkout", "Account checkout", null, null, []],
    ["env-a:run:billing", "billing", null, null, []],
  ]);
});
