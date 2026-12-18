import {
  EnvironmentId,
  ProviderDriverKind,
  type ServerSelfUpdateCapability,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  collectChannelSwitchTargets,
  localSwitchBlockReason,
  collectServerUpdateTargets,
  describeUpdateCapsule,
  finishMachineProviders,
  machineProviderFailure,
  resolveUpdateRunMachineStatus,
  resolveFleetTargetVersion,
  resolveRestoredRetry,
  runUpdateEverything,
  type UpdateEverythingMachine,
  type UpdateRunMachine,
} from "./updateEverything.logic";

function machine(
  id: string,
  serverVersion: string,
  selfUpdate: ServerSelfUpdateCapability | undefined,
  overrides: Partial<UpdateEverythingMachine> = {},
): UpdateEverythingMachine {
  return {
    environmentId: EnvironmentId.make(id),
    label: id,
    serverConfig: {
      environment: {
        environmentId: EnvironmentId.make(id),
        label: id,
        platform: { os: "linux", arch: "x64" },
        serverVersion,
        capabilities: {
          repositoryIdentity: true,
          ...(selfUpdate ? { serverSelfUpdate: selfUpdate } : {}),
          ...(selfUpdate === "desktop-managed"
            ? { desktopAppUpdate: true, desktopAppChannelSwitch: true }
            : {}),
        },
      },
      settings: { continueThreadsAfterServerUpdate: false },
    },
    connected: true,
    hostedByThisApp: false,
    canMaintain: true,
    updateState: { status: "idle" },
    ...overrides,
  };
}

// A desktop-mode server the desktop app cannot control, such as a WSL backend or an older app.
function withoutDesktopControl(base: UpdateEverythingMachine): UpdateEverythingMachine {
  return {
    ...base,
    serverConfig: {
      ...base.serverConfig!,
      environment: {
        ...base.serverConfig!.environment,
        capabilities: { repositoryIdentity: true, serverSelfUpdate: "desktop-managed" },
      },
    },
  };
}

describe("resolveFleetTargetVersion", () => {
  it("moves servers to a newer release on this app's track only", () => {
    const offered = "0.1.14-nightly.20261201.5550";
    expect(resolveFleetTargetVersion(offered, "0.1.14-nightly.20261201.5564")).toBe(
      "0.1.14-nightly.20261201.5564",
    );
    expect(resolveFleetTargetVersion(offered, "0.1.14-nightly.20261201.5530")).toBe(offered);
    expect(resolveFleetTargetVersion(offered, "0.1.15")).toBe(offered);
    expect(resolveFleetTargetVersion(offered, null)).toBe(offered);
  });
});

describe("collectServerUpdateTargets", () => {
  it("updates remote servers that can move to the target and names every skipped one", () => {
    const { targets, skipped } = collectServerUpdateTargets(
      [
        machine("this-app", "0.0.40", "desktop-managed", { hostedByThisApp: true }),
        machine("service", "0.0.40", "boot-service"),
        machine("nightly-service", "0.0.49-nightly.20261001.3", "boot-service"),
        machine("other-desktop", "0.0.49-nightly.20261001.3", "desktop-managed"),
        machine("offline", "0.0.40", "boot-service", { connected: false }),
        machine("never-connected", "0.0.40", "boot-service", { serverConfig: null }),
        machine("no-scope", "0.0.40", "boot-service", { canMaintain: false }),
        machine("busy", "0.0.40", "boot-service", {
          updateState: {
            status: "running",
            stage: "downloading",
            fromVersion: "0.0.40",
            targetVersion: "0.0.50",
          },
        }),
        machine("current", "0.0.50", "boot-service"),
        machine("current-offline", "0.0.50", "boot-service", { connected: false }),
        machine("manual", "0.0.40", undefined),
        withoutDesktopControl(machine("wsl-backend", "0.0.40", "desktop-managed")),
      ],
      "0.0.50",
    );

    expect(targets.map((target) => [target.serverLabel, target.targetVersion])).toEqual([
      ["service", "0.0.50"],
      ["other-desktop", "0.0.50"],
    ]);
    expect(skipped.map((entry) => [entry.label, entry.reason])).toEqual([
      ["nightly-service", "on the nightly channel"],
      ["offline", "not connected"],
      ["never-connected", "still loading"],
      ["no-scope", "no permission"],
      ["busy", "already updating"],
      ["manual", "needs a manual update"],
      ["wsl-backend", "update T3 Code on that machine"],
    ]);
  });
});

describe("collectChannelSwitchTargets", () => {
  const NIGHTLY = "0.1.4-nightly.20261027.3796";
  const OLD_NIGHTLY = "0.1.3-nightly.20261001.3500";
  const NEWER_NIGHTLY = "0.1.4-nightly.20261020.3700";
  // What each server reports as its database's highest migration.
  const host = (
    base: UpdateEverythingMachine,
    databaseMigration: number | undefined,
    os: "linux" | "darwin" = "linux",
  ): UpdateEverythingMachine => ({
    ...base,
    serverConfig: {
      ...base.serverConfig!,
      environment: {
        ...base.serverConfig!.environment,
        platform: { os, arch: "x64" },
        ...(databaseMigration === undefined ? {} : { databaseMigration }),
      },
    },
  });

  it("moves nightly hosts to stable only when stable knows their database", () => {
    const stable = { channel: "latest" as const, version: "0.1.3", databaseMigration: 69 };
    const { targets, skipped } = collectChannelSwitchTargets(
      [
        host(machine("this-app", NIGHTLY, "desktop-managed", { hostedByThisApp: true }), 72),
        host(machine("old-service", OLD_NIGHTLY, "boot-service"), 69),
        // Service launchers refuse older versions, even when the database allows it.
        host(machine("newer-service", NEWER_NIGHTLY, "boot-service"), 69),
        host(machine("linux-desktop", OLD_NIGHTLY, "desktop-managed"), 69),
        host(machine("new-service", NIGHTLY, "boot-service"), 72),
        host(machine("old-server", "0.1.2-nightly.20260901.3000", "boot-service"), undefined),
        host(machine("mac-desktop", OLD_NIGHTLY, "desktop-managed"), 69, "darwin"),
        host(machine("preview", "0.1.3-preview.20261026.3702", "boot-service"), 69),
        host(machine("stable", "0.1.3", "boot-service"), 69),
        host(machine("stable-desktop", "0.1.2", "desktop-managed"), 68),
        // Already current, but its saved track may still say Nightly.
        host(machine("current-desktop", "0.1.3", "desktop-managed"), 69, "darwin"),
      ],
      stable,
    );

    expect(
      targets.map((target) => [
        target.serverLabel,
        target.targetVersion,
        target.channel,
        target.trackOnly ?? false,
      ]),
    ).toEqual([
      ["old-service", "0.1.3", undefined, false],
      ["linux-desktop", "0.1.3", "latest", false],
      ["stable-desktop", "0.1.3", "latest", false],
      ["current-desktop", "0.1.3", "latest", true],
    ]);
    expect(targets.every((target) => target.targetDatabaseMigration === 69)).toBe(true);
    expect(skipped.map((entry) => [entry.label, entry.reason])).toEqual([
      ["newer-service", "run `t3 update --channel stable --allow-downgrade` there"],
      [
        "new-service",
        "its database has changes 0.1.3 does not support yet; stay on Nightly until Stable has them",
      ],
      ["old-server", "its server predates database checks; update it on Nightly first"],
      ["mac-desktop", "switch the Mac app on that Mac"],
      ["preview", "runs a preview build"],
    ]);
  });

  const managedHost = (base: UpdateEverythingMachine): UpdateEverythingMachine => ({
    ...base,
    serverConfig: {
      ...base.serverConfig!,
      managedPolicy: {
        organization: "Example Corp",
        lockedSettings: [],
        limits: { updates: { mode: "auto", allowNightly: false } },
      },
    },
  });

  it("moves stable hosts to nightly only when nightly knows their database", () => {
    const nightly = { channel: "nightly" as const, version: NIGHTLY, databaseMigration: 72 };
    const { targets, skipped } = collectChannelSwitchTargets(
      [
        host(machine("service", "0.1.2", "boot-service"), 70),
        // A Stable tag built a migration the latest Nightly does not have yet.
        host(machine("ahead", "0.1.3", "boot-service"), 73),
        withoutDesktopControl(machine("old-desktop", "0.1.2", "desktop-managed")),
        // Already on Nightly, so it needs an update rather than a channel switch.
        withoutDesktopControl(machine("behind-desktop", OLD_NIGHTLY, "desktop-managed")),
        machine("current", NIGHTLY, "boot-service"),
        // The server refuses a track its policy rules out, so the dialog skips it up front.
        managedHost(host(machine("no-nightly", "0.1.2", "boot-service"), 70)),
      ],
      nightly,
    );

    expect(targets.map((target) => [target.serverLabel, target.targetVersion])).toEqual([
      ["service", NIGHTLY],
    ]);
    expect(skipped.map((entry) => [entry.label, entry.reason])).toEqual([
      [
        "ahead",
        `its database has changes ${NIGHTLY} does not support yet; stay on Stable until Nightly has them`,
      ],
      ["old-desktop", "change the update track on that machine"],
      ["behind-desktop", "update T3 Code on that machine"],
      [
        "no-nightly",
        "Example Corp manages T3 Code updates. Only stable releases can be installed.",
      ],
    ]);
  });
});

describe("localSwitchBlockReason", () => {
  it("checks every server this app hosts, and only while connected", () => {
    const stable = { channel: "latest" as const, version: "0.1.3", databaseMigration: 69 };
    const nightly = "0.1.4-nightly.20261027.3796";

    const windows = { connected: true, databaseMigration: 69 };
    expect(localSwitchBlockReason(nightly, stable, [windows], 1, true)).toBeNull();
    // A WSL server's newer migration blocks the reinstall that would restart it.
    expect(
      localSwitchBlockReason(
        nightly,
        stable,
        [windows, { connected: true, databaseMigration: 72 }],
        2,
        true,
      ),
    ).toContain("does not support yet");
    // A WSL backend still starting has no client entry, so its database is unchecked.
    expect(localSwitchBlockReason(nightly, stable, [windows], 2, true)).toBe(
      "This app cannot switch: its server is not connected, so its database cannot be checked.",
    );
    // A cached head from a disconnected server proves nothing.
    expect(
      localSwitchBlockReason(
        nightly,
        stable,
        [{ connected: false, databaseMigration: 69 }],
        1,
        true,
      ),
    ).toBe(
      "This app cannot switch: its server is not connected, so its database cannot be checked.",
    );
    expect(localSwitchBlockReason("0.1.3", stable, [], 1, true)).toBeNull();
    // A primary backend still starting has no entry or bootstrap yet, unless Local environment is off.
    expect(localSwitchBlockReason(nightly, stable, [], 0, true)).toBe(
      "This app cannot switch: its server is not connected, so its database cannot be checked.",
    );
    expect(localSwitchBlockReason(nightly, stable, [], 0, false)).toBeNull();
  });
});

describe("runUpdateEverything", () => {
  it("still updates remote machines when the local download fails", async () => {
    const calls: string[] = [];
    const machineA = EnvironmentId.make("machine-a");
    const result = await runUpdateEverything({
      prepareLocal: async () => null,
      providerMachineIds: [machineA],
      updateProviders: async (onMachineFinished) => {
        calls.push("providers");
        onMachineFinished(machineA);
      },
      servers: [{ environmentId: machineA }],
      updateServer: async () => {
        calls.push("servers");
        return "updated";
      },
    });

    expect(calls).toEqual(["providers", "servers"]);
    expect(result.localVersion).toBeNull();
    expect(await Promise.all(result.servers)).toEqual(["updated"]);
  });

  it("pipelines each machine's server update while another machine's providers are still pending", async () => {
    const machineA = EnvironmentId.make("machine-a");
    const machineB = EnvironmentId.make("machine-b");
    const machineC = EnvironmentId.make("machine-c");
    const machineD = EnvironmentId.make("machine-d");
    const providersA = Promise.withResolvers<void>();
    const providersB = Promise.withResolvers<void>();
    const providersD = Promise.withResolvers<void>();
    const providersNotifiedB = Promise.withResolvers<void>();
    const stageB = Promise.withResolvers<void>();
    const serverStarted = new Map<EnvironmentId, PromiseWithResolvers<void>>([
      [machineA, Promise.withResolvers<void>()],
      [machineB, Promise.withResolvers<void>()],
      [machineC, Promise.withResolvers<void>()],
      [machineD, Promise.withResolvers<void>()],
    ]);
    const serverDone = new Map<EnvironmentId, PromiseWithResolvers<void>>([
      [machineA, Promise.withResolvers<void>()],
      [machineB, Promise.withResolvers<void>()],
      [machineC, Promise.withResolvers<void>()],
      [machineD, Promise.withResolvers<void>()],
    ]);
    const serverFinished = new Map<EnvironmentId, PromiseWithResolvers<void>>([
      [machineA, Promise.withResolvers<void>()],
      [machineB, Promise.withResolvers<void>()],
      [machineC, Promise.withResolvers<void>()],
      [machineD, Promise.withResolvers<void>()],
    ]);
    const events: string[] = [];
    let settled = false;

    const run = runUpdateEverything({
      prepareLocal: async () => "0.2.0",
      providerMachineIds: [machineA, machineB, machineD],
      updateProviders: async (onMachineFinished) => {
        await Promise.all([
          providersA.promise.then(() => {
            events.push("providers-done:a");
            onMachineFinished(machineA);
          }),
          providersB.promise.then(() => {
            events.push("providers-done:b");
            onMachineFinished(machineB);
            providersNotifiedB.resolve();
          }),
          providersD.promise.then(() => {
            events.push("providers-done:d");
            onMachineFinished(machineD);
          }),
        ]);
        return ["a", "b", "d"];
      },
      stageServers: () => new Map([[machineB, stageB.promise]]),
      servers: [
        { environmentId: machineA },
        { environmentId: machineB },
        { environmentId: machineC },
        { environmentId: machineD },
      ],
      updateServer: async ({ environmentId }) => {
        events.push(`server-start:${environmentId}`);
        serverStarted.get(environmentId)!.resolve();
        await serverDone.get(environmentId)!.promise;
        events.push(`server-done:${environmentId}`);
        serverFinished.get(environmentId)!.resolve();
        return environmentId;
      },
    }).then((outcome) => {
      settled = true;
      return outcome;
    });

    // Server-only Machine C starts and completes immediately while A, B, and D update providers.
    await serverStarted.get(machineC)!.promise;
    serverDone.get(machineC)!.resolve();
    await serverFinished.get(machineC)!.promise;
    expect(events).toEqual(["server-start:machine-c", "server-done:machine-c"]);

    // Machine B finishes providers while stageB is still pending. Machine D finishes providers
    // afterward with no stage and starts its server; B must still be waiting on stageB.
    providersB.resolve();
    await providersNotifiedB.promise;
    providersD.resolve();
    await serverStarted.get(machineD)!.promise;
    expect(events).not.toContain("server-start:machine-b");

    serverDone.get(machineD)!.resolve();
    await serverFinished.get(machineD)!.promise;

    // Rejecting stageB unblocks Machine B and lets it complete while Machine A is still blocked.
    stageB.reject(new Error("stage failed"));
    await serverStarted.get(machineB)!.promise;
    serverDone.get(machineB)!.resolve();
    await serverFinished.get(machineB)!.promise;
    expect(events).toEqual([
      "server-start:machine-c",
      "server-done:machine-c",
      "providers-done:b",
      "providers-done:d",
      "server-start:machine-d",
      "server-done:machine-d",
      "server-start:machine-b",
      "server-done:machine-b",
    ]);

    // Desktop restart cannot begin while Machine A is still updating providers.
    expect(settled).toBe(false);

    // Unblock Machine A; its server runs and only then does the whole run settle.
    providersA.resolve();
    await serverStarted.get(machineA)!.promise;
    expect(settled).toBe(false);

    serverDone.get(machineA)!.resolve();
    const outcome = await run;
    expect(settled).toBe(true);
    expect(outcome.localVersion).toBe("0.2.0");
    expect(outcome.providers).toEqual(["a", "b", "d"]);
    expect(await Promise.all(outcome.servers)).toEqual([machineA, machineB, machineC, machineD]);
  });

  it("releases unnotified provider gates when updateProviders resolves", async () => {
    const machineA = EnvironmentId.make("machine-a");
    const outcome = await runUpdateEverything({
      prepareLocal: async () => null,
      providerMachineIds: [machineA],
      updateProviders: async () => "done-without-callback",
      servers: [{ environmentId: machineA }],
      updateServer: async ({ environmentId }) => environmentId,
    });

    expect(outcome.providers).toBe("done-without-callback");
    expect(await Promise.all(outcome.servers)).toEqual([machineA]);
  });

  it("skips gated servers and waits for already-started servers when updateProviders fails", async () => {
    const machineA = EnvironmentId.make("machine-a");
    const machineB = EnvironmentId.make("machine-b");
    const startedB = Promise.withResolvers<void>();
    const doneB = Promise.withResolvers<void>();
    const providersFail = Promise.withResolvers<void>();
    const providersThrew = Promise.withResolvers<void>();
    const started: EnvironmentId[] = [];
    let bDone = false;
    let bDoneAtRejection: boolean | null = null;

    const settled = runUpdateEverything({
      prepareLocal: async () => null,
      providerMachineIds: [machineA],
      updateProviders: async () => {
        await providersFail.promise;
        providersThrew.resolve();
        throw new Error("providers failed");
      },
      servers: [{ environmentId: machineA }, { environmentId: machineB }],
      updateServer: async ({ environmentId }) => {
        started.push(environmentId);
        if (environmentId === machineB) {
          startedB.resolve();
          await doneB.promise;
          bDone = true;
        }
        return environmentId;
      },
    }).then(
      () => null,
      (error: unknown) => {
        bDoneAtRejection = bDone;
        return error;
      },
    );

    await startedB.promise;
    providersFail.resolve();
    await providersThrew.promise;
    // Drain all microtasks so a fail-fast rejection settles before doneB resolves.
    await new Promise<void>((resolve) => {
      const channel = new MessageChannel();
      channel.port1.onmessage = () => {
        channel.port1.close();
        channel.port2.close();
        resolve();
      };
      channel.port2.postMessage(undefined);
    });
    expect(bDoneAtRejection).toBeNull();

    doneB.resolve();
    const error = await settled;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("providers failed");
    expect(bDoneAtRejection).toBe(true);
    expect(started).toEqual([machineB]);

    // Synchronous throws in updateProviders also release gated servers cleanly without hanging.
    const syncStarted: EnvironmentId[] = [];
    await expect(
      runUpdateEverything({
        prepareLocal: async () => null,
        providerMachineIds: [machineA],
        updateProviders: () => {
          throw new Error("sync provider throw");
        },
        servers: [{ environmentId: machineA }],
        updateServer: async ({ environmentId }) => {
          syncStarted.push(environmentId);
          return environmentId;
        },
      }),
    ).rejects.toThrow("sync provider throw");
    expect(syncStarted).toEqual([]);
  });
});

describe("resolveRestoredRetry", () => {
  // A row the relaunched app rebuilt from its saved handoff: no target, only the version.
  const restored = (id: string): UpdateRunMachine => ({
    environmentId: EnvironmentId.make(id),
    label: id,
    updatesProviders: false,
    server: null,
    handedOffVersion: "0.1.12",
    startedAt: 0,
    result: "failed",
    failure: "Not back after 32 minutes",
    providerFailure: null,
  });

  it("rebuilds the target from the server as it is now, so the capsule offers Retry", () => {
    const retry = resolveRestoredRetry(restored("remote"), [
      machine("other", "0.1.10", "boot-service"),
      machine("remote", "0.1.10", "boot-service"),
    ]);
    expect(retry).toEqual({
      environmentId: "remote",
      serverLabel: "remote",
      selfUpdate: "boot-service",
      installation: undefined,
      desktopAppUpdate: false,
      targetVersion: "0.1.12",
    });
    const run = { localVersion: null, phase: "updating" as const, restartAt: null, machines: [] };
    const view = { machine: restored("remote"), status: "failed" as const, restoredRetry: retry };
    expect(describeUpdateCapsule(run, [view], null, 0).action).toBe("retry");
    expect(describeUpdateCapsule(run, [{ ...view, restoredRetry: null }], null, 0).action).toBe(
      "dismiss",
    );
  });
});

it("settles provider-only rows independently and keeps pending server work visible", () => {
  const row: UpdateRunMachine = {
    environmentId: EnvironmentId.make("fast"),
    label: "Fast",
    updatesProviders: true,
    server: null,
    handedOffVersion: null,
    startedAt: 0,
    result: null,
    failure: null,
    providerFailure: null,
  };
  expect(resolveUpdateRunMachineStatus(row, { status: "idle" })).toBe("providers");
  expect(finishMachineProviders(row, null)).toMatchObject({
    result: "done",
    updatesProviders: false,
  });
  const failure = machineProviderFailure([
    { status: "failed", line: "offline" },
    { status: "updated", driver: ProviderDriverKind.make("codex"), message: null },
    { status: "interrupted" },
  ]);
  expect(machineProviderFailure([{ status: "interrupted" }])).toBe("Provider update interrupted");
  expect(finishMachineProviders(row, failure)).toMatchObject({
    result: "failed",
    failure: "offline",
  });
  const server = {
    environmentId: row.environmentId,
    serverLabel: row.label,
    selfUpdate: "boot-service" as const,
    desktopAppUpdate: false,
    targetVersion: "0.1.12",
  };
  const pending = finishMachineProviders({ ...row, server }, failure);
  expect(resolveUpdateRunMachineStatus(pending, { status: "idle" })).toBe("waiting");
  expect(pending).toMatchObject({
    result: null,
    updatesProviders: false,
    providerFailure: "offline",
    server,
  });
});
