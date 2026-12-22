import {
  EnvironmentId,
  type HostResourcesSnapshot,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ThreadHandoffOption,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  type MigrationProvider,
  type MigrationThreadShell,
  eligibleMigrationTargets,
  isAvailableForAuto,
  machineCanRunThread,
  pickMigrationTarget,
  selectAutoPlacedThreadsToMigrate,
  threadMustLeaveItsMachine,
} from "./autoPlacementMigration.logic";

const SOURCE = EnvironmentId.make("env-source");
const BIG = EnvironmentId.make("env-big");
const SMALL = EnvironmentId.make("env-small");
const MANUAL = EnvironmentId.make("env-manual");
const OFFLINE = EnvironmentId.make("env-offline");
const NOW = 1_000_000;

function thread(
  id: string,
  overrides: Partial<MigrationThreadShell> & { readonly running?: boolean } = {},
): MigrationThreadShell {
  const { running, ...rest } = overrides;
  return {
    environmentId: SOURCE,
    id: ThreadId.make(id),
    autoPlaced: true,
    archivedAt: null,
    deletedAt: null,
    handoff: null,
    runtime: (running
      ? { status: "running", activeRunId: "run-1" }
      : { status: "idle", activeRunId: null }) as unknown as MigrationThreadShell["runtime"],
    pendingBackgroundTasks: [],
    ...rest,
  };
}

function option(environmentId: EnvironmentId, reason: string | null = null): ThreadHandoffOption {
  return { environmentId, label: environmentId, projectId: null, reason };
}

function sample(
  cpuCount: number,
  cpuUtilization: number,
  alwaysOn?: boolean,
): {
  resources: HostResourcesSnapshot;
  receivedAt: number;
  alwaysOn?: boolean;
} {
  return {
    ...(alwaysOn === undefined ? {} : { alwaysOn }),
    resources: {
      sampledAt: NOW,
      cpuUtilization,
      cpuCount,
      availableMemoryBytes: 8e9,
      totalMemoryBytes: 16e9,
    },
    receivedAt: NOW,
  };
}

const connected = (environmentId: EnvironmentId) => environmentId !== OFFLINE;
const canRunAnywhere = () => true;

describe("selectAutoPlacedThreadsToMigrate", () => {
  it("selects the threads Auto machine selection put on the machine turned to Manual only", () => {
    const idle = thread("auto-idle");
    const running = thread("auto-running", { running: true });
    const subagent = thread("auto-subagent", {
      pendingBackgroundTasks: [
        { kind: "subagent" },
      ] as unknown as MigrationThreadShell["pendingBackgroundTasks"],
    });
    const result = selectAutoPlacedThreadsToMigrate([idle, running, subagent], SOURCE);
    expect(result.idle.map((candidate) => candidate.id)).toEqual(["auto-idle"]);
    // A running turn is never cut off: those threads wait for it to end.
    expect(result.busy.map((candidate) => candidate.id)).toEqual(["auto-running", "auto-subagent"]);
  });

  it("leaves threads the user pinned to the machine where they are", () => {
    const auto = thread("auto");
    const pinned = thread("pinned", { autoPlaced: false });
    const pinnedRunning = thread("pinned-running", { autoPlaced: false, running: true });
    // Threads from servers or clients that predate the flag read as pinned.
    const { autoPlaced: _autoPlaced, ...unmarked } = thread("unmarked");
    const result = selectAutoPlacedThreadsToMigrate(
      [auto, pinned, pinnedRunning, unmarked],
      SOURCE,
    );
    expect(result.idle.map((candidate) => candidate.id)).toEqual(["auto"]);
    expect(result.busy).toEqual([]);
  });

  it("skips Auto threads on other machines and threads that cannot move", () => {
    const elsewhere = thread("elsewhere", { environmentId: BIG });
    const archived = thread("archived", { archivedAt: "2026-12-01T00:00:00.000Z" });
    const deleted = thread("deleted", { deletedAt: "2026-12-01T00:00:00.000Z" });
    const moving = thread("moving", {
      handoff: {
        state: "departing",
        handoffId: "h1",
        environmentId: BIG,
        label: "big",
      } as MigrationThreadShell["handoff"],
    });
    const retry = thread("retry", {
      handoff: {
        state: "failed",
        handoffId: "h2",
        environmentId: BIG,
        label: "big",
        lastError: "boom",
      } as MigrationThreadShell["handoff"],
    });
    const result = selectAutoPlacedThreadsToMigrate(
      [elsewhere, archived, deleted, moving, retry],
      SOURCE,
    );
    // A failed move can be tried again.
    expect(result.idle.map((candidate) => candidate.id)).toEqual(["retry"]);
    expect(result.busy).toEqual([]);
  });
});

describe("migration targets", () => {
  it("treats weight 0 as Manual only and an unset weight as Normal", () => {
    expect(isAvailableForAuto({ [MANUAL]: 0 }, MANUAL)).toBe(false);
    expect(isAvailableForAuto({}, BIG)).toBe(true);
    expect(isAvailableForAuto({ [SMALL]: 25 }, SMALL)).toBe(true);
  });

  it("skips Manual-only, offline, unreachable and source machines", () => {
    const options = [
      option(SOURCE),
      option(MANUAL),
      option(OFFLINE),
      option(SMALL, "Not answering right now."),
      option(BIG),
    ];
    const eligible = eligibleMigrationTargets(options, {
      sourceEnvironmentId: SOURCE,
      weights: { [SOURCE]: 0, [MANUAL]: 0 },
      isConnected: connected,
      canRunThread: canRunAnywhere,
      canCloneProject: () => false,
    });
    expect(eligible.map((candidate) => candidate.environmentId)).toEqual([BIG]);
  });

  it("takes a machine without the project only when it can be cloned there", () => {
    const missing = { ...option(SMALL, "No project there."), projectSelectionRequired: true };
    const several = { ...option(BIG, "Pick one."), projectSelectionRequired: true };
    const eligible = (canClone: boolean) =>
      eligibleMigrationTargets([missing, { ...several, projectChoices: [] }], {
        sourceEnvironmentId: SOURCE,
        weights: { [SOURCE]: 0 },
        isConnected: connected,
        canRunThread: canRunAnywhere,
        canCloneProject: () => canClone,
      }).map((candidate) => candidate.environmentId);
    expect(eligible(true)).toEqual([SMALL]);
    expect(eligible(false)).toEqual([]);
  });

  it("picks the machine with the most free capacity, weighted by its preference", () => {
    const options = [option(BIG), option(SMALL), option(MANUAL), option(OFFLINE)];
    const resources = new Map([
      [BIG, sample(8, 0.5)],
      [SMALL, sample(4, 0.5)],
      // Idle and huge, but out of Auto or unreachable from this client.
      [MANUAL, sample(64, 0)],
      [OFFLINE, sample(64, 0)],
    ]);
    const input = {
      sourceEnvironmentId: SOURCE,
      isConnected: connected,
      canRunThread: canRunAnywhere,
      canCloneProject: () => false,
      resources,
      now: NOW,
    };
    expect(
      pickMigrationTarget(options, { ...input, weights: { [MANUAL]: 0 } })?.environmentId,
    ).toBe(BIG);
    // Prefer (100) on the smaller machine outweighs Less often (25) on the bigger one.
    expect(
      pickMigrationTarget(options, { ...input, weights: { [MANUAL]: 0, [BIG]: 25, [SMALL]: 100 } })
        ?.environmentId,
    ).toBe(SMALL);
  });

  it("falls back to the highest preference when no machine has a fresh sample", () => {
    const options = [option(BIG), option(SMALL)];
    const target = pickMigrationTarget(options, {
      sourceEnvironmentId: SOURCE,
      weights: { [BIG]: 25, [SMALL]: 100 },
      isConnected: connected,
      canRunThread: canRunAnywhere,
      canCloneProject: () => false,
      resources: new Map(),
      now: NOW,
    });
    expect(target?.environmentId).toBe(SMALL);
  });

  it("finds no target when every other machine is Manual only or offline", () => {
    const target = pickMigrationTarget([option(MANUAL), option(OFFLINE), option(SOURCE)], {
      sourceEnvironmentId: SOURCE,
      weights: { [MANUAL]: 0 },
      isConnected: connected,
      canRunThread: canRunAnywhere,
      canCloneProject: () => false,
      resources: new Map([[MANUAL, sample(8, 0)]]),
      now: NOW,
    });
    expect(target).toBeNull();
  });
});

describe("threadMustLeaveItsMachine", () => {
  it("is true only for movable Auto threads on a Manual-only machine", () => {
    expect(threadMustLeaveItsMachine(thread("auto"), { [SOURCE]: 0 })).toBe(true);
    // Running threads still have to leave; the queue waits for the turn to end.
    expect(threadMustLeaveItsMachine(thread("busy", { running: true }), { [SOURCE]: 0 })).toBe(
      true,
    );
    expect(threadMustLeaveItsMachine(thread("auto"), { [SOURCE]: 50 })).toBe(false);
    expect(threadMustLeaveItsMachine(thread("auto"), {})).toBe(false);
    expect(
      threadMustLeaveItsMachine(thread("pinned", { autoPlaced: false }), { [SOURCE]: 0 }),
    ).toBe(false);
  });
});

describe("provider eligibility", () => {
  const CODEX = ProviderInstanceId.make("codex");
  const CODEX_WORK = ProviderInstanceId.make("codex-work");
  const codexDriver = ProviderDriverKind.make("codex");
  const claudeDriver = ProviderDriverKind.make("claudeAgent");

  function provider(overrides: Partial<MigrationProvider> = {}): MigrationProvider {
    return {
      instanceId: CODEX,
      driver: codexDriver,
      enabled: true,
      installed: true,
      status: "ready",
      availability: "available",
      auth: { status: "authenticated" },
      ...overrides,
    } as MigrationProvider;
  }

  const required = { instanceId: CODEX, driver: codexDriver };
  const enabled = (candidate: MigrationProvider) => candidate.enabled;

  it("needs the thread's provider instance, usable, on the target", () => {
    expect(machineCanRunThread([provider()], required, enabled)).toBe(true);
    expect(machineCanRunThread(undefined, required, enabled)).toBe(false);
    expect(machineCanRunThread([provider({ instanceId: CODEX_WORK })], required, enabled)).toBe(
      false,
    );
    // Same instance id, other provider: the thread's model would not exist there.
    expect(machineCanRunThread([provider({ driver: claudeDriver })], required, enabled)).toBe(
      false,
    );
    for (const unusable of [
      provider({ enabled: false }),
      provider({ installed: false }),
      provider({ status: "error" }),
      provider({ auth: { status: "unauthenticated" } }),
      provider({ availability: "unavailable" }),
    ]) {
      expect(machineCanRunThread([unusable], required, enabled)).toBe(false);
    }
    // Turned off for the project on the target.
    expect(machineCanRunThread([provider()], required, () => false)).toBe(false);
    // The source does not list the instance, so any driver under that instance id will do.
    expect(
      machineCanRunThread(
        [provider({ driver: claudeDriver })],
        { instanceId: CODEX, driver: null },
        enabled,
      ),
    ).toBe(true);
  });

  it("chooses among machines that can run the thread", () => {
    const providersByMachine = new Map<EnvironmentId, ReadonlyArray<MigrationProvider>>([
      // The biggest machine lacks the thread's provider.
      [BIG, [provider({ instanceId: CODEX_WORK })]],
      [SMALL, [provider()]],
    ]);
    const target = pickMigrationTarget([option(BIG), option(SMALL)], {
      sourceEnvironmentId: SOURCE,
      weights: {},
      isConnected: connected,
      canRunThread: (candidate) =>
        machineCanRunThread(providersByMachine.get(candidate.environmentId), required, enabled),
      canCloneProject: () => false,
      resources: new Map([
        [BIG, sample(64, 0)],
        [SMALL, sample(2, 0.5)],
      ]),
      now: NOW,
    });
    expect(target?.environmentId).toBe(SMALL);
    expect(
      pickMigrationTarget([option(BIG)], {
        sourceEnvironmentId: SOURCE,
        weights: {},
        isConnected: connected,
        canRunThread: (candidate) =>
          machineCanRunThread(providersByMachine.get(candidate.environmentId), required, enabled),
        canCloneProject: () => false,
        resources: new Map(),
        now: NOW,
      }),
    ).toBeNull();
  });
});

describe("saturated machines", () => {
  it("prefers an always-on machine over a bigger one that sleeps, as Auto does", () => {
    const target = pickMigrationTarget([option(BIG), option(SMALL)], {
      sourceEnvironmentId: SOURCE,
      weights: {},
      isConnected: connected,
      canRunThread: canRunAnywhere,
      canCloneProject: () => false,
      resources: new Map([
        [BIG, sample(64, 0, false)],
        [SMALL, sample(2, 0.5)],
      ]),
      now: NOW,
    });
    expect(target?.environmentId).toBe(SMALL);
  });

  it("prefers a machine whose load is unknown over one a fresh sample shows saturated", () => {
    const target = pickMigrationTarget([option(BIG), option(SMALL)], {
      sourceEnvironmentId: SOURCE,
      // The saturated machine has the higher preference.
      weights: { [BIG]: 100, [SMALL]: 25 },
      isConnected: connected,
      canRunThread: canRunAnywhere,
      canCloneProject: () => false,
      resources: new Map([[BIG, sample(8, 0.99)]]),
      now: NOW,
    });
    expect(target?.environmentId).toBe(SMALL);
  });

  it("still moves the thread when every machine is saturated", () => {
    const target = pickMigrationTarget([option(BIG), option(SMALL)], {
      sourceEnvironmentId: SOURCE,
      weights: { [BIG]: 25, [SMALL]: 100 },
      isConnected: connected,
      canRunThread: canRunAnywhere,
      canCloneProject: () => false,
      resources: new Map([
        [BIG, sample(8, 0.99)],
        [SMALL, sample(8, 0.97)],
      ]),
      now: NOW,
    });
    expect(target?.environmentId).toBe(SMALL);
  });
});
