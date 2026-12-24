import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type SandboxProfileInfo } from "@t3tools/contracts/sandbox";
import { describe, expect, it } from "vite-plus/test";

import {
  resolveActiveThreadMoveTargets,
  type ThreadMoveCandidateEnvironment,
} from "./threadMove.logic";

const macEnvId = EnvironmentId.make("env:mac");
const sandboxEnvId = EnvironmentId.make("env:sandbox");
const serverEnvId = EnvironmentId.make("env:linux");
const macProjectId = ProjectId.make("project:mac");

const profiles: ReadonlyArray<SandboxProfileInfo> = [
  {
    name: "default",
    provider: "daytona",
    sandboxCount: 0,
    plugins: [],
    isDefault: true,
    source: null,
    shared: true,
    hasT3Plugin: false,
    hasSshPlugin: true,
    hasTailscalePlugin: false,
  },
  {
    name: "gpu",
    provider: "daytona",
    sandboxCount: 0,
    plugins: [],
    isDefault: false,
    source: null,
    shared: false,
    hasT3Plugin: false,
    hasSshPlugin: true,
    hasTailscalePlugin: false,
  },
];

const macCandidate: ThreadMoveCandidateEnvironment = {
  environmentId: macEnvId,
  label: "MacBook Pro",
  machineKind: "laptop",
  projectId: macProjectId,
  isSandbox: false,
  isLocal: true,
  connected: true,
  canOperate: true,
  supportsClientHandoff: true,
};

function baseInput() {
  return {
    isServerThread: true,
    environmentId: macEnvId,
    isArchived: false,
    isRunning: false,
    hasRunningSubagents: false,
    handoff: undefined,
    linkOrigin: undefined,
    canOperateSource: true,
    sourceSupportsClientHandoff: true,
    isSandboxEnvironment: false,
    sandboxSleepState: null,
    isGitRepo: true,
    sandboxHostEnvironmentId: macEnvId,
    sandboxHostConnected: true,
    sandboxCliAvailable: true,
    sandboxProfiles: profiles,
    statusDefaultProfile: "default",
    preferredDefaultProfile: "gpu",
    availableEnvironments: [macCandidate],
    canContinueElsewhere: false,
    isBusy: false,
  };
}

describe("resolveActiveThreadMoveTargets", () => {
  it("offers Move to new sandbox for a local Mac git thread with resolved default profile", () => {
    const targets = resolveActiveThreadMoveTargets(baseInput());
    expect(targets.showDeviceMenu).toBe(true);
    expect(targets.sourceBlockedReason).toBeNull();
    expect(targets.newSandbox).toEqual({
      hostEnvironmentId: macEnvId,
      profiles,
      defaultProfile: "gpu",
      disabledReason: null,
    });
    expect(targets.environments).toEqual([]);
  });

  it("disables new sandbox for non-git threads while keeping the device menu visible", () => {
    const targets = resolveActiveThreadMoveTargets({
      ...baseInput(),
      isGitRepo: false,
    });
    expect(targets.showDeviceMenu).toBe(true);
    expect(targets.newSandbox?.disabledReason).toBe("Sandboxes require a Git repository.");
  });

  it("offers Local and flags needsAddProject when moving from awake or asleep sandboxes", () => {
    const targets = resolveActiveThreadMoveTargets({
      ...baseInput(),
      environmentId: sandboxEnvId,
      isSandboxEnvironment: true,
      sandboxSleepState: "asleep",
      availableEnvironments: [
        {
          environmentId: serverEnvId,
          label: "Build Box",
          machineKind: "linux",
          projectId: ProjectId.make("project:linux"),
          isSandbox: false,
          isLocal: false,
          connected: true,
          canOperate: true,
          supportsClientHandoff: true,
        },
        {
          ...macCandidate,
          projectId: null,
        },
      ],
    });
    expect(targets.showDeviceMenu).toBe(true);
    expect(targets.sourceBlockedReason).toBeNull();
    expect(targets.newSandbox).toBeNull();
    // Local environment sorts first even when it still needs AddProjectToMachine.
    expect(
      targets.environments.map((env) => ({ id: env.environmentId, add: env.needsAddProject })),
    ).toEqual([
      { id: macEnvId, add: true },
      { id: serverEnvId, add: false },
    ]);
    expect(targets.environments[0]?.disabledReason).toBeNull();
  });

  it("blocks deleted sandboxes, active runs, running subagents, and fenced or already-moved threads", () => {
    expect(
      resolveActiveThreadMoveTargets({
        ...baseInput(),
        environmentId: sandboxEnvId,
        isSandboxEnvironment: true,
        sandboxSleepState: "deleted",
      }).environments[0]?.disabledReason,
    ).toBe("This sandbox has been deleted.");

    expect(
      resolveActiveThreadMoveTargets({
        ...baseInput(),
        isRunning: true,
      }).newSandbox?.disabledReason,
    ).toBe("Stop the active run before moving this thread.");

    expect(
      resolveActiveThreadMoveTargets({
        ...baseInput(),
        hasRunningSubagents: true,
      }).newSandbox?.disabledReason,
    ).toBe("Wait for running subagents to finish before moving.");

    expect(
      resolveActiveThreadMoveTargets({
        ...baseInput(),
        linkOrigin: {
          sessionId: "sess-1",
          label: "Remote",
        },
      }).newSandbox?.disabledReason,
    ).toBe("Adopt this thread before moving it.");

    expect(
      resolveActiveThreadMoveTargets({
        ...baseInput(),
        handoff: {
          state: "departed",
          handoffId: "h1",
          environmentId: sandboxEnvId,
          label: "Sandbox",
          threadId: ThreadId.make("thread:moved"),
        },
      }).newSandbox?.disabledReason,
    ).toBe("This thread has already been moved.");
  });

  it("filters out sandboxes, disconnected targets, or servers without clientThreadHandoff", () => {
    const targets = resolveActiveThreadMoveTargets({
      ...baseInput(),
      sandboxCliAvailable: false,
      availableEnvironments: [
        macCandidate,
        {
          environmentId: sandboxEnvId,
          label: "Existing Sandbox",
          machineKind: "linux",
          projectId: null,
          isSandbox: true,
          isLocal: false,
          connected: true,
          canOperate: true,
          supportsClientHandoff: true,
        },
        {
          environmentId: serverEnvId,
          label: "Old Linux",
          machineKind: "linux",
          projectId: ProjectId.make("p:old"),
          isSandbox: false,
          isLocal: false,
          connected: true,
          canOperate: true,
          supportsClientHandoff: false,
        },
        {
          environmentId: EnvironmentId.make("env:offline"),
          label: "Offline Server",
          machineKind: "linux",
          projectId: ProjectId.make("p:off"),
          isSandbox: false,
          isLocal: false,
          connected: false,
          canOperate: true,
          supportsClientHandoff: true,
        },
      ],
    });
    expect(targets.showDeviceMenu).toBe(false);
    expect(targets.newSandbox).toBeNull();
    expect(targets.environments).toEqual([]);
  });

  it("allows moving a sleeping sandbox before its server config loads and prioritizes deleted state", () => {
    const sleepingTargets = resolveActiveThreadMoveTargets({
      ...baseInput(),
      environmentId: sandboxEnvId,
      isSandboxEnvironment: true,
      sandboxSleepState: "asleep",
      sourceSupportsClientHandoff: null,
      availableEnvironments: [macCandidate],
    });
    expect(sleepingTargets.sourceBlockedReason).toBeNull();
    expect(sleepingTargets.environments[0]?.disabledReason).toBeNull();

    expect(
      resolveActiveThreadMoveTargets({
        ...baseInput(),
        environmentId: sandboxEnvId,
        isSandboxEnvironment: true,
        sandboxSleepState: "deleted",
        sourceSupportsClientHandoff: null,
        availableEnvironments: [macCandidate],
      }).environments[0]?.disabledReason,
    ).toBe("This sandbox has been deleted.");

    expect(
      resolveActiveThreadMoveTargets({
        ...baseInput(),
        sourceSupportsClientHandoff: null,
      }).newSandbox?.disabledReason,
    ).toBe("Connect to this environment to move threads.");

    expect(
      resolveActiveThreadMoveTargets({
        ...baseInput(),
        sourceSupportsClientHandoff: false,
      }).newSandbox?.disabledReason,
    ).toBe("Update this environment to move threads.");
  });
});
