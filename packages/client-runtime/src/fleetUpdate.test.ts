import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { describe, expect, it } from "@effect/vitest";
import { afterEach, vi } from "vite-plus/test";

import {
  collectFleetReleaseChannels,
  createFleetUpdateRun,
  fetchLatestChannelRelease,
  fleetRunningThreadsWarning,
  fleetUpdateIndicator,
  isFleetUpdateRunSettledSuccess,
  isServerAtTargetVersion,
  planFleetUpdate,
  resolveFleetRunMachineStatus,
  type FleetUpdateMachine,
} from "./fleetUpdate.ts";

afterEach(() => vi.unstubAllGlobals());

const makeProvider = (overrides: Partial<ServerProvider> = {}): ServerProvider =>
  ({
    driver: "claudeAgent",
    instanceId: "claudeAgent",
    displayName: "Claude",
    enabled: true,
    installed: true,
    availability: "available",
    version: "1.0.0",
    checkedAt: "2026-10-01T00:00:00.000Z",
    versionAdvisory: {
      status: "behind_latest",
      latestVersion: "1.2.0",
      canUpdate: true,
      updateCommand: "npm i -g @anthropic-ai/claude-code",
    },
    ...overrides,
  }) as ServerProvider;

const makeMachine = (
  id: string,
  overrides: Partial<FleetUpdateMachine> = {},
): FleetUpdateMachine => ({
  environmentId: EnvironmentId.make(id),
  label: id,
  enabled: true,
  connected: true,
  outdated: false,
  serverVersion: "0.9.0",
  serverConfig: {
    environment: {
      environmentId: EnvironmentId.make(id),
      label: id,
      serverVersion: "0.9.0",
      platform: { os: "linux", arch: "x64" },
      capabilities: {
        serverSelfUpdate: "boot-service",
        serverUpdateStaging: true,
      },
    } as NonNullable<FleetUpdateMachine["serverConfig"]>["environment"],
    providers: [],
    settings: { continueThreadsAfterServerUpdate: true },
  },
  canMaintain: true,
  canManageProviders: true,
  updateState: { status: "idle" },
  runningThreadCount: 0,
  ...overrides,
});

describe("fleetUpdate", () => {
  it("deduplicates release channels across enabled reachable machines", () => {
    const channels = collectFleetReleaseChannels([
      makeMachine("a", { serverVersion: "0.9.0" }),
      makeMachine("b", { serverVersion: "0.8.5" }),
      makeMachine("c", { serverVersion: "0.9.0-nightly.20261001.1" }),
      makeMachine("off", { enabled: false, serverVersion: "0.9.0-preview.20261001.1" }),
      makeMachine("down", { connected: false, serverVersion: "0.9.0-preview.20261001.1" }),
      makeMachine("outdated", {
        connected: false,
        outdated: true,
        serverVersion: "0.8.0-preview.20261001.1",
      }),
    ]);
    expect(channels).toEqual(["stable", "nightly", "preview"]);
  });

  it("updates providers on a host outside the fleet release channels", () => {
    const phone = makeMachine("phone", {
      serverVersion: null,
      serverConfig: { ...makeMachine("phone").serverConfig!, providers: [makeProvider()] },
    });
    expect(collectFleetReleaseChannels([phone])).toEqual([]);
    const plan = planFleetUpdate([phone], {
      versions: { stable: "1.0.0" },
      errors: {},
      outdatedErrors: new Map(),
    });
    expect(plan.serverTargets).toEqual([]);
    expect(plan.skippedRows).toEqual([]);
    expect(plan.providerUpdateCount).toBe(1);
  });

  it("plans server, desktop-managed, outdated, provider, and skipped machines accurately", () => {
    const machines: FleetUpdateMachine[] = [
      makeMachine("linux-srv", {
        label: "Linux box",
        runningThreadCount: 2,
        serverConfig: {
          ...makeMachine("linux-srv").serverConfig!,
          providers: [makeProvider()],
        },
      }),
      makeMachine("mac-desktop", {
        label: "MacBook",
        runningThreadCount: 1,
        serverConfig: {
          environment: {
            ...makeMachine("mac-desktop").serverConfig!.environment,
            serverVersion: "0.9.0-nightly.20261001.1",
            capabilities: {
              repositoryIdentity: true,
              serverSelfUpdate: "desktop-managed",
              desktopAppUpdate: true,
            },
          },
          providers: [],
          settings: { continueThreadsAfterServerUpdate: false },
        },
        serverVersion: "0.9.0-nightly.20261001.1",
      }),
      makeMachine("old-desktop", {
        label: "Old Desktop",
        serverConfig: {
          environment: {
            ...makeMachine("old-desktop").serverConfig!.environment,
            capabilities: {
              repositoryIdentity: true,
              serverSelfUpdate: "desktop-managed",
              desktopAppUpdate: false,
            },
          },
          providers: [
            makeProvider({
              driver: ProviderDriverKind.make("codex"),
              instanceId: ProviderInstanceId.make("codex"),
              displayName: "Codex",
            }),
          ],
          settings: { continueThreadsAfterServerUpdate: true },
        },
      }),
      makeMachine("outdated-box", {
        label: "Outdated VPS",
        connected: false,
        outdated: true,
        serverVersion: "0.7.0",
        serverConfig: null,
      }),
      makeMachine("current-box", {
        label: "Current",
        serverVersion: "0.9.5",
        serverConfig: {
          ...makeMachine("current-box").serverConfig!,
          environment: {
            ...makeMachine("current-box").serverConfig!.environment,
            serverVersion: "0.9.5",
          },
        },
      }),
      makeMachine("off-box", { label: "Off", enabled: false, connected: false }),
      makeMachine("offline-box", {
        label: "Offline",
        connected: false,
        connectionError: "Timed out",
      }),
      makeMachine("readonly-box", { label: "Read-only", canMaintain: false }),
      makeMachine("manual-box", {
        label: "Manual",
        serverConfig: {
          ...makeMachine("manual-box").serverConfig!,
          environment: {
            ...makeMachine("manual-box").serverConfig!.environment,
            capabilities: { repositoryIdentity: true },
          },
        },
      }),
    ];

    const plan = planFleetUpdate(machines, {
      versions: {
        stable: "0.9.5",
        nightly: "0.9.0-nightly.20261002.1",
      },
      errors: {},
      outdatedErrors: new Map(),
    });

    expect(
      plan.serverTargets.map((target) => [target.label, target.targetVersion, target.outdated]),
    ).toEqual([
      ["Linux box", "0.9.5", false],
      ["MacBook", "0.9.0-nightly.20261002.1", false],
      ["Outdated VPS", "0.9.5", true],
    ]);
    expect(
      plan.providerMachines.map((machine) => [machine.label, machine.candidates.length]),
    ).toEqual([
      ["Linux box", 1],
      ["Old Desktop", 1],
    ]);
    expect(plan.updatingRows.map((row) => row.label)).toEqual([
      "Linux box",
      "MacBook",
      "Old Desktop",
      "Outdated VPS",
    ]);
    expect(plan.skippedRows.map((row) => [row.label, row.skipped])).toEqual([
      ["Old Desktop", "update T3 Code on that machine"],
      ["Off", "turned off"],
      ["Offline", "Timed out"],
      ["Read-only", "no permission"],
      ["Manual", "needs a manual update"],
    ]);
    expect(plan.runningThreads).toEqual({ total: 3, continuing: 2, stopped: 1 });
    expect(fleetRunningThreadsWarning(plan.runningThreads)).toBe(
      "3 running threads will be interrupted. 2 can resume after the restart.",
    );
  });

  it("filters incompatible, active, or non-updatable providers", () => {
    const plan = planFleetUpdate(
      [
        makeMachine("providers-box", {
          serverVersion: "0.9.5",
          serverConfig: {
            ...makeMachine("providers-box").serverConfig!,
            environment: {
              ...makeMachine("providers-box").serverConfig!.environment,
              serverVersion: "0.9.5",
            },
            providers: [
              makeProvider({
                driver: ProviderDriverKind.make("claudeAgent"),
                instanceId: ProviderInstanceId.make("claudeAgent"),
              }),
              makeProvider({
                driver: ProviderDriverKind.make("codex"),
                instanceId: ProviderInstanceId.make("codex"),
                compatibilityAdvisory: { latestVersionStatus: "broken", message: "Broken" },
              } as Partial<ServerProvider>),
              makeProvider({
                driver: ProviderDriverKind.make("cursor"),
                instanceId: ProviderInstanceId.make("cursor"),
                updateState: { status: "running", startedAt: "2026-10-01T00:00:00.000Z" },
              } as Partial<ServerProvider>),
            ],
          },
        }),
      ],
      { versions: { stable: "0.9.5" }, errors: {}, outdatedErrors: new Map() },
    );
    expect(plan.providerMachines[0]?.candidates.map((candidate) => candidate.driver)).toEqual([
      "claudeAgent",
    ]);
  });

  it("tracks run phases, live server status, and header indicator", () => {
    const plan = planFleetUpdate(
      [
        makeMachine("box-a", {
          label: "Box A",
          serverConfig: {
            ...makeMachine("box-a").serverConfig!,
            providers: [makeProvider()],
          },
        }),
      ],
      { versions: { stable: "0.9.5" }, errors: {}, outdatedErrors: new Map() },
    );
    const run = createFleetUpdateRun(plan, 1000);
    expect(run.phase).toBe("providers");
    expect(fleetUpdateIndicator(run)).toBe("running");
    expect(resolveFleetRunMachineStatus(run.machines[0]!, "providers", { status: "idle" })).toBe(
      "providers",
    );
    expect(
      resolveFleetRunMachineStatus(run.machines[0]!, "servers", {
        status: "running",
        stage: "downloading",
        fromVersion: "0.9.0",
        targetVersion: "0.9.5",
      }),
    ).toBe("downloading");
    expect(
      resolveFleetRunMachineStatus(run.machines[0]!, "servers", {
        status: "running",
        stage: "resuming",
        fromVersion: "0.9.0",
        targetVersion: "0.9.5",
      }),
    ).toBe("restarting");
    const failed = {
      phase: "done" as const,
      machines: [{ ...run.machines[0]!, result: "failed" as const, failure: "boom" }],
    };
    const finished = {
      phase: "done" as const,
      machines: [{ ...run.machines[0]!, result: "done" as const, failure: null }],
    };
    expect(fleetUpdateIndicator(failed)).toBe("failed");
    expect(fleetUpdateIndicator(finished)).toBe("idle");
    expect(isFleetUpdateRunSettledSuccess(finished)).toBe(true);
    expect(isFleetUpdateRunSettledSuccess(null)).toBe(false);
    expect(isFleetUpdateRunSettledSuccess(run)).toBe(false);
    expect(
      isFleetUpdateRunSettledSuccess({
        phase: "providers",
        machines: [{ ...run.machines[0]!, result: "done", failure: null }],
      }),
    ).toBe(false);
    expect(isFleetUpdateRunSettledSuccess(failed)).toBe(false);

    expect(isServerAtTargetVersion("1.2.0", "1.2.0")).toBe(true);
    expect(isServerAtTargetVersion("1.2.1", "1.2.0")).toBe(true);
    expect(isServerAtTargetVersion("1.1.9", "1.2.0")).toBe(false);
    expect(isServerAtTargetVersion(null, "1.2.0")).toBe(false);
  });

  it.effect("fetches latest release per channel from GitHub public pages", () =>
    Effect.gen(function* () {
      const mockClient = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            request.url.endsWith("/latest")
              ? new Response(JSON.stringify({ tag_name: "v1.2.3" }), { status: 200 })
              : new Response(
                  `<feed><entry><id>tag:github.com,2008:Repository/1/v1.2.4-nightly.20261002.1</id></entry></feed>`,
                  { status: 200 },
                ),
          ),
        ),
      );
      const stable = yield* fetchLatestChannelRelease("stable").pipe(
        Effect.provideService(HttpClient.HttpClient, mockClient),
      );
      const nightly = yield* fetchLatestChannelRelease("nightly").pipe(
        Effect.provideService(HttpClient.HttpClient, mockClient),
      );
      expect(stable).toBe("1.2.3");
      expect(nightly).toBe("1.2.4-nightly.20261002.1");

      const prereleaseOnlyClient = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            request.url.endsWith("/latest")
              ? new Response(JSON.stringify({ payload: { releasesIndexRoute: {} } }), {
                  status: 200,
                })
              : new Response(JSON.stringify([{ tag_name: "v1.2.4-nightly.20261002.1" }]), {
                  status: 200,
                }),
          ),
        ),
      );
      const missingStable = yield* fetchLatestChannelRelease("stable").pipe(
        Effect.provideService(HttpClient.HttpClient, prereleaseOnlyClient),
        Effect.flip,
      );
      expect(missingStable.message).toBe("No stable release was found.");
    }),
  );
});
