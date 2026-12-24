import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type SandboxEntry, type SandboxProfileInfo } from "@t3tools/contracts/sandbox";
import { describe, expect, it } from "vite-plus/test";

import {
  normalizeRepoIdentifier,
  partitionConsolidatedTargets,
  rankSandboxesForProject,
  repoMatchesSandbox,
  resolveDefaultRunTargetPanelView,
  resolveEffectiveProfile,
  resolveRunTargetTriggerSummary,
  resolveSandboxLaunchTriggerLabel,
  resolveSandboxTargetExplicitBranch,
  summarizeSandboxTarget,
  validateDraftSandboxName,
} from "./BranchToolbarSandboxSelector.logic";

const PROFILES: SandboxProfileInfo[] = [
  {
    name: "dev",
    provider: "modal",
    sandboxCount: 2,
    plugins: ["ssh", "github"],
    isDefault: true,
    source: null,
    shared: true,
    hasT3Plugin: false,
    hasSshPlugin: true,
    hasTailscalePlugin: false,
  },
  {
    name: "t3-cloud",
    provider: "modal",
    sandboxCount: 1,
    plugins: ["t3"],
    isDefault: false,
    source: null,
    shared: false,
    hasT3Plugin: true,
    hasSshPlugin: false,
    hasTailscalePlugin: false,
  },
];

const SANDBOXES: SandboxEntry[] = [
  {
    name: "zeta-asleep",
    profile: "dev",
    status: "asleep",
    since: null,
    owner: null,
    repo: "cole/other-repo",
    branch: "main",
    kind: null,
    sshHost: "sbx-zeta",
    hasT3Plugin: false,
    hasSshPlugin: true,
  },
  {
    name: "alpha-awake-other",
    profile: "dev",
    status: "awake",
    since: "5m",
    owner: null,
    repo: "cole/unrelated",
    branch: "main",
    kind: null,
    sshHost: "sbx-alpha",
    hasT3Plugin: false,
    hasSshPlugin: true,
  },
  {
    name: "match-asleep",
    profile: "t3-cloud",
    status: "asleep",
    since: null,
    owner: null,
    repo: "https://github.com/Spandrel/sbxctl.git",
    branch: "feat/x",
    kind: null,
    sshHost: null,
    hasT3Plugin: true,
    hasSshPlugin: false,
  },
  {
    name: "match-awake",
    profile: "dev",
    status: "awake",
    since: "1m",
    owner: null,
    repo: "spandrel/sbxctl",
    branch: "main",
    kind: null,
    sshHost: "sbx-match",
    hasT3Plugin: false,
    hasSshPlugin: true,
  },
];

describe("BranchToolbarSandboxSelector.logic", () => {
  it("normalizes git HTTPS, SCP, and slug repo identifiers", () => {
    expect(normalizeRepoIdentifier("https://github.com/Spandrel/sbxctl.git")).toBe(
      "spandrel/sbxctl",
    );
    expect(normalizeRepoIdentifier("git@github.com:Spandrel/sbxctl.git")).toBe("spandrel/sbxctl");
    expect(normalizeRepoIdentifier("spandrel/sbxctl")).toBe("spandrel/sbxctl");
    expect(normalizeRepoIdentifier("   ")).toBeNull();
  });

  it("matches sandbox repos against project remote URLs", () => {
    expect(repoMatchesSandbox("spandrel/sbxctl", "https://github.com/Spandrel/sbxctl.git")).toBe(
      true,
    );
    expect(repoMatchesSandbox("sbxctl", "git@github.com:spandrel/sbxctl.git")).toBe(true);
    expect(repoMatchesSandbox("other/repo", "git@github.com:spandrel/sbxctl.git")).toBe(false);
  });

  it("ranks repo matches first, then awake status, then name", () => {
    const ranked = rankSandboxesForProject({
      sandboxes: SANDBOXES,
      projectRepoUrl: "git@github.com:spandrel/sbxctl.git",
    });
    expect(ranked.map((entry) => entry.name)).toEqual([
      "match-awake",
      "match-asleep",
      "alpha-awake-other",
      "zeta-asleep",
    ]);
  });

  it("validates draft sandbox names", () => {
    expect(validateDraftSandboxName("")).toBeNull();
    expect(validateDraftSandboxName("my-box-1")).toBeNull();
    expect(validateDraftSandboxName("a")).toBeNull();
    expect(validateDraftSandboxName("-bad")).not.toBeNull();
    expect(validateDraftSandboxName("UpperCase")).not.toBeNull();
    expect(validateDraftSandboxName("a".repeat(32))).not.toBeNull();
  });

  it("resolves effective profile with fallback to default", () => {
    expect(resolveEffectiveProfile(PROFILES, "dev", "t3-cloud")).toBe("t3-cloud");
    expect(resolveEffectiveProfile(PROFILES, "dev", "missing")).toBe("dev");
    expect(resolveEffectiveProfile(PROFILES, null)).toBe("dev");
    expect(resolveEffectiveProfile([], "dev")).toBeNull();
  });

  it("summarizes trigger labels across all sandbox modes", () => {
    expect(
      summarizeSandboxTarget({
        target: { mode: "local" },
        sandboxes: SANDBOXES,
        defaultProfile: "dev",
      }),
    ).toEqual({
      mode: "local",
      label: "Local",
      isAwake: false,
      profile: null,
    });

    expect(
      summarizeSandboxTarget({
        target: { mode: "new", profile: "t3-cloud" },
        sandboxes: SANDBOXES,
        defaultProfile: "dev",
      }),
    ).toEqual({
      mode: "new",
      label: "New (t3-cloud)",
      isAwake: false,
      profile: "t3-cloud",
    });

    expect(
      summarizeSandboxTarget({
        target: { mode: "existing", sandboxName: "match-awake" },
        sandboxes: SANDBOXES,
        defaultProfile: "dev",
      }),
    ).toEqual({
      mode: "existing",
      label: "match-awake",
      isAwake: true,
      profile: "dev",
    });
  });

  it("partitions machine environments while deduplicating connected sandboxes and preserving primary", () => {
    const macId = EnvironmentId.make("env-mac");
    const sandboxEnvId = EnvironmentId.make("env-sbx-match");
    const remoteServerId = EnvironmentId.make("env-remote");
    const environments = [
      { environmentId: macId, isPrimary: true, label: "MacBook Pro" },
      { environmentId: sandboxEnvId, isPrimary: false, label: "match-awake" },
      { environmentId: remoteServerId, isPrimary: false, label: "Build Box" },
    ] as const;

    const partitioned = partitionConsolidatedTargets({
      availableEnvironments: environments,
      sandboxes: SANDBOXES,
      matchConnectedEnvironment: (sandbox) => {
        if (sandbox.name === "match-awake") return sandboxEnvId;
        if (sandbox.name === "zeta-asleep") return macId;
        return null;
      },
    });

    expect(partitioned.machineEnvironments.map((env) => env.environmentId)).toEqual([
      macId,
      remoteServerId,
    ]);
    expect(partitioned.sandboxConnectedEnvironmentIds).toEqual(new Set([sandboxEnvId, macId]));
    expect(partitioned.connectedEnvBySandboxName.get("match-awake")).toBe(sandboxEnvId);
    expect(partitioned.connectedEnvBySandboxName.has("alpha-awake-other")).toBe(false);

    const orphanedSandboxId = EnvironmentId.make("env-sbx-orphan");
    const partitionedWithOrphan = partitionConsolidatedTargets({
      availableEnvironments: [
        ...environments,
        { environmentId: orphanedSandboxId, isPrimary: false, label: "sbx deleted-box" },
      ],
      sandboxes: SANDBOXES,
      matchConnectedEnvironment: (sandbox) =>
        sandbox.name === "match-awake" ? sandboxEnvId : null,
      isSandboxEnvironment: (env) => env.environmentId === orphanedSandboxId,
    });
    expect(partitionedWithOrphan.machineEnvironments.map((env) => env.environmentId)).toEqual([
      macId,
      remoteServerId,
    ]);
  });

  it("resolves consolidated trigger summaries across machine, auto balance, and sandbox states", () => {
    expect(
      resolveRunTargetTriggerSummary({
        sandboxNameScript: "latin",
        target: { mode: "local" },
        sandboxes: SANDBOXES,
        defaultProfile: "dev",
        activeEnvironment: { label: "MacBook Pro", machine: "laptop" },
      }),
    ).toEqual({
      kind: "machine",
      label: "MacBook Pro",
      machine: "laptop",
      isAwake: false,
      hasStatusDot: false,
      isHighlighted: false,
    });

    expect(
      resolveRunTargetTriggerSummary({
        sandboxNameScript: "latin",
        target: { mode: "local" },
        sandboxes: SANDBOXES,
        defaultProfile: "dev",
        activeEnvironment: { label: "MacBook Pro", machine: "laptop" },
        autoEnvironmentLabel: "Auto balance",
      }),
    ).toEqual({
      kind: "auto",
      label: "Auto balance",
      machine: "laptop",
      isAwake: false,
      hasStatusDot: false,
      isHighlighted: false,
    });

    expect(
      resolveRunTargetTriggerSummary({
        sandboxNameScript: "latin",
        target: { mode: "existing", sandboxName: "match-awake" },
        sandboxes: SANDBOXES,
        defaultProfile: "dev",
        activeEnvironment: { label: "MacBook Pro", machine: "laptop" },
      }),
    ).toEqual({
      kind: "sandbox-existing",
      label: "match-awake",
      machine: "server",
      isAwake: true,
      hasStatusDot: true,
      isHighlighted: true,
    });

    expect(
      resolveRunTargetTriggerSummary({
        sandboxNameScript: "latin",
        target: { mode: "local" },
        sandboxes: SANDBOXES,
        defaultProfile: "dev",
        activeEnvironment: { label: "match-asleep", machine: "server" },
        activeSandboxFromEnvironment: SANDBOXES[2],
      }),
    ).toEqual({
      kind: "sandbox-existing",
      label: "match-asleep",
      machine: "server",
      isAwake: false,
      hasStatusDot: true,
      isHighlighted: true,
    });

    expect(
      resolveRunTargetTriggerSummary({
        sandboxNameScript: "latin",
        target: { mode: "new", sandboxName: "custom-box", profile: "t3-cloud" },
        sandboxes: SANDBOXES,
        defaultProfile: "dev",
        activeEnvironment: { label: "MacBook Pro", machine: "laptop" },
      }),
    ).toEqual({
      kind: "sandbox-new",
      label: "custom-box",
      machine: "server",
      isAwake: false,
      hasStatusDot: false,
      isHighlighted: true,
    });

    expect(
      resolveRunTargetTriggerSummary({
        sandboxNameScript: "latin",
        target: { mode: "new", profile: "t3-cloud" },
        sandboxes: SANDBOXES,
        defaultProfile: "dev",
        activeEnvironment: { label: "MacBook Pro", machine: "laptop" },
      }),
    ).toEqual({
      kind: "sandbox-new",
      label: "New · t3-cloud",
      machine: "server",
      isAwake: false,
      hasStatusDot: false,
      isHighlighted: true,
    });

    expect(
      resolveRunTargetTriggerSummary({
        sandboxNameScript: "latin",
        target: { mode: "new" },
        sandboxes: SANDBOXES,
        defaultProfile: null,
        activeEnvironment: { label: "MacBook Pro", machine: "laptop" },
      }),
    ).toEqual({
      kind: "sandbox-new",
      label: "New sandbox",
      machine: "server",
      isAwake: false,
      hasStatusDot: false,
      isHighlighted: true,
    });

    expect(
      resolveRunTargetTriggerSummary({
        sandboxNameScript: "latin",
        target: { mode: "local" },
        sandboxes: SANDBOXES,
        defaultProfile: "dev",
        activeEnvironment: { label: "fresh-box", machine: "server" },
        activeSandboxFromEnvironment: null,
        activeSandboxEnvironmentFallback: { label: "fresh-box" },
      }),
    ).toEqual({
      kind: "sandbox-existing",
      label: "fresh-box",
      machine: "server",
      isAwake: true,
      hasStatusDot: true,
      isHighlighted: true,
    });
  });

  it("resolves explicit sandbox branches from target.branch or legacy useCurrentBranch", () => {
    expect(
      resolveSandboxTargetExplicitBranch({ mode: "new", branch: "feat/custom" }, "feat/local"),
    ).toBe("feat/custom");
    expect(
      resolveSandboxTargetExplicitBranch(
        { mode: "new", branch: "   ", useCurrentBranch: true },
        "feat/local",
      ),
    ).toBe("feat/local");
    expect(
      resolveSandboxTargetExplicitBranch({ mode: "new", useCurrentBranch: true }, "feat/local"),
    ).toBe("feat/local");
    expect(resolveSandboxTargetExplicitBranch({ mode: "new" }, "feat/local")).toBeNull();
  });

  it("defaults the run target popover to New sandbox unless sbxctl is unavailable or a sandbox is already selected", () => {
    expect(resolveDefaultRunTargetPanelView({})).toBe("new");
    expect(resolveDefaultRunTargetPanelView({ sandboxCliAvailable: null })).toBe("new");
    expect(resolveDefaultRunTargetPanelView({ sandboxCliAvailable: true })).toBe("new");
    expect(
      resolveDefaultRunTargetPanelView({ sandboxCliAvailable: true, targetKind: "machine" }),
    ).toBe("new");
    expect(
      resolveDefaultRunTargetPanelView({ sandboxCliAvailable: true, targetKind: "auto" }),
    ).toBe("new");
    expect(
      resolveDefaultRunTargetPanelView({ sandboxCliAvailable: true, targetKind: "sandbox-new" }),
    ).toBe("new");
    expect(resolveDefaultRunTargetPanelView({ targetKind: "sandbox-existing" })).toBe("targets");
    expect(
      resolveDefaultRunTargetPanelView({
        sandboxCliAvailable: true,
        targetKind: "sandbox-existing",
      }),
    ).toBe("targets");
    expect(resolveDefaultRunTargetPanelView({ sandboxCliAvailable: false })).toBe("targets");
  });

  it("pins a preferred or newly created sandbox first in rankSandboxesForProject", () => {
    const ranked = rankSandboxesForProject({
      sandboxes: SANDBOXES,
      projectRepoUrl: "git@github.com:spandrel/sbxctl.git",
      preferredSandboxName: "zeta-asleep",
    });
    expect(ranked.map((entry) => entry.name)).toEqual([
      "zeta-asleep",
      "match-awake",
      "match-asleep",
      "alpha-awake-other",
    ]);
  });

  it("formats live sandbox launch states for the Run on trigger", () => {
    expect(
      resolveSandboxLaunchTriggerLabel(
        {
          phase: "ensuring",
          sandboxName: null,
          stageLabel: "Creating and booting sandbox…",
          mode: "new",
        },
        "latin",
      ),
    ).toEqual({
      label: "Creating sandbox…",
      suffix: null,
      tooltip: "Creating and booting sandbox…",
    });

    expect(
      resolveSandboxLaunchTriggerLabel(
        {
          phase: "ensuring",
          sandboxName: "sbxctl-a1b2",
          stageLabel: "Installing workspace",
          mode: "new",
        },
        "latin",
      ),
    ).toEqual({
      label: "sbxctl-a1b2",
      suffix: "Creating…",
      tooltip: "sbxctl-a1b2 · Creating… · Installing workspace",
    });

    expect(
      resolveSandboxLaunchTriggerLabel(
        {
          phase: "ensuring",
          sandboxName: "sbxctl-a1b2",
          stageLabel: "Waking sandbox",
          mode: "wake",
        },
        "latin",
      ),
    ).toEqual({
      label: "sbxctl-a1b2",
      suffix: "Waking…",
      tooltip: "sbxctl-a1b2 · Waking… · Waking sandbox",
    });

    expect(
      resolveSandboxLaunchTriggerLabel(
        {
          phase: "ensuring",
          sandboxName: "sbxctl-a1b2",
          stageLabel: "",
          mode: "existing",
        },
        "latin",
      ),
    ).toEqual({
      label: "sbxctl-a1b2",
      suffix: "Starting…",
      tooltip: "sbxctl-a1b2 · Starting…",
    });

    expect(
      resolveSandboxLaunchTriggerLabel(
        {
          phase: "connecting",
          sandboxName: "sbxctl-a1b2",
          stageLabel: "",
          mode: "new",
        },
        "latin",
      ).suffix,
    ).toBe("Connecting…");
    expect(
      resolveSandboxLaunchTriggerLabel(
        {
          phase: "opening_project",
          sandboxName: "sbxctl-a1b2",
          stageLabel: "",
          mode: "new",
        },
        "latin",
      ).suffix,
    ).toBe("Opening…");
    expect(
      resolveSandboxLaunchTriggerLabel(
        {
          phase: "waiting_auth",
          sandboxName: "sbxctl-a1b2",
          stageLabel: "",
          mode: "new",
        },
        "latin",
      ).suffix,
    ).toBe("Sign in…");
    expect(
      resolveSandboxLaunchTriggerLabel(
        {
          phase: "dispatching",
          sandboxName: "sbxctl-a1b2",
          stageLabel: "",
          mode: "new",
        },
        "latin",
      ).suffix,
    ).toBe("Sending…");
  });
});
