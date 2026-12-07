import type {
  EnvironmentId,
  EnvironmentMachineKind,
  SandboxEntry,
  SandboxProfileInfo,
} from "@t3tools/contracts";
import { msg } from "gt-react";

import type { DraftSandboxTarget } from "../composerDraftStore";
import { m, type MessageResolver } from "../i18n/messages";
import type { SandboxDispatchMode, SandboxDispatchPhase } from "./chat/SandboxSetupBanner";

const DEFAULT_DRAFT_SANDBOX_TARGET: DraftSandboxTarget = {
  mode: "local",
};

const SANDBOX_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const MAX_SANDBOX_NAME_LENGTH = 63;

export function normalizeDraftSandboxTarget(
  target: DraftSandboxTarget | undefined,
): DraftSandboxTarget {
  return target ?? DEFAULT_DRAFT_SANDBOX_TARGET;
}

export function validateDraftSandboxName(
  name: string,
  resolve: MessageResolver = m,
): string | null {
  const trimmed = name.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed.length > MAX_SANDBOX_NAME_LENGTH) {
    return resolve(msg("Sandbox name must be 63 characters or fewer."));
  }
  if (!SANDBOX_NAME_PATTERN.test(trimmed)) {
    return resolve(
      msg("Use lowercase letters, numbers, and hyphens (start and end with a letter or number)."),
    );
  }
  return null;
}

export function normalizeRepoIdentifier(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (trimmed.length === 0) return null;

  // SSH SCP-like syntax: git@github.com:owner/repo(.git)
  const scpMatch = /^[^@/\s]+@[^:/\s]+:(.+)$/.exec(trimmed);
  if (scpMatch?.[1]) {
    return scpMatch[1]
      .replace(/\.git$/i, "")
      .replace(/^\/+/, "")
      .toLowerCase();
  }

  // URL syntax: https://github.com/owner/repo(.git) or ssh://...
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const path = parsed.pathname.replace(/^\/+/, "").replace(/\.git$/i, "");
      return path.length > 0 ? path.toLowerCase() : null;
    } catch {
      return trimmed.replace(/\.git$/i, "").toLowerCase();
    }
  }

  return trimmed
    .replace(/\.git$/i, "")
    .replace(/^\/+/, "")
    .toLowerCase();
}

export function repoMatchesSandbox(
  sandboxRepo: string | null | undefined,
  projectRepoUrl: string | null | undefined,
): boolean {
  const left = normalizeRepoIdentifier(sandboxRepo);
  const right = normalizeRepoIdentifier(projectRepoUrl);
  if (!left || !right) return false;
  if (left === right) return true;
  // Also match owner/repo against bare repo name if either side lacks an owner slash
  if (!left.includes("/") || !right.includes("/")) {
    const leftBase = left.split("/").pop();
    const rightBase = right.split("/").pop();
    return Boolean(leftBase && rightBase && leftBase === rightBase);
  }
  return false;
}

export function resolveEffectiveProfile(
  profiles: ReadonlyArray<SandboxProfileInfo>,
  defaultProfile: string | null,
  selectedProfile?: string,
): string | null {
  if (selectedProfile && profiles.some((profile) => profile.name === selectedProfile)) {
    return selectedProfile;
  }
  if (defaultProfile && profiles.some((profile) => profile.name === defaultProfile)) {
    return defaultProfile;
  }
  return profiles.find((profile) => profile.isDefault)?.name ?? profiles[0]?.name ?? null;
}

export function rankSandboxesForProject(input: {
  readonly sandboxes: ReadonlyArray<SandboxEntry>;
  readonly projectRepoUrl?: string | null | undefined;
  readonly preferredProfile?: string | null | undefined;
  readonly preferredSandboxName?: string | null | undefined;
}): ReadonlyArray<SandboxEntry> {
  const { sandboxes, projectRepoUrl, preferredProfile, preferredSandboxName } = input;
  const preferredName = preferredSandboxName?.trim() || null;
  return [...sandboxes].toSorted((left, right) => {
    if (preferredName) {
      const leftPreferredScore = left.name === preferredName ? 0 : 1;
      const rightPreferredScore = right.name === preferredName ? 0 : 1;
      if (leftPreferredScore !== rightPreferredScore) {
        return leftPreferredScore - rightPreferredScore;
      }
    }

    const leftRepoScore = repoMatchesSandbox(left.repo, projectRepoUrl) ? 0 : 1;
    const rightRepoScore = repoMatchesSandbox(right.repo, projectRepoUrl) ? 0 : 1;
    if (leftRepoScore !== rightRepoScore) return leftRepoScore - rightRepoScore;

    if (preferredProfile) {
      const leftProfileScore = left.profile === preferredProfile ? 0 : 1;
      const rightProfileScore = right.profile === preferredProfile ? 0 : 1;
      if (leftProfileScore !== rightProfileScore) return leftProfileScore - rightProfileScore;
    }

    const leftStatusScore = left.status === "awake" ? 0 : 1;
    const rightStatusScore = right.status === "awake" ? 0 : 1;
    if (leftStatusScore !== rightStatusScore) return leftStatusScore - rightStatusScore;

    return left.name.localeCompare(right.name);
  });
}

export function resolveDefaultRunTargetPanelView(input: {
  readonly sandboxCliAvailable?: boolean | null | undefined;
}): "new" | "targets" {
  return input.sandboxCliAvailable === false ? "targets" : "new";
}

export function resolveSandboxTargetExplicitBranch(
  target: DraftSandboxTarget,
  currentBranch?: string | null | undefined,
): string | null {
  const explicit = target.branch?.trim();
  if (explicit && explicit.length > 0) {
    return explicit;
  }
  if (target.useCurrentBranch && currentBranch && currentBranch.trim().length > 0) {
    return currentBranch.trim();
  }
  return null;
}

export interface SandboxTriggerSummary {
  readonly mode: DraftSandboxTarget["mode"];
  readonly label: string;
  readonly isAwake: boolean;
  readonly profile: string | null;
}

export function summarizeSandboxTarget(
  input: {
    readonly target: DraftSandboxTarget;
    readonly sandboxes: ReadonlyArray<SandboxEntry>;
    readonly defaultProfile: string | null;
  },
  resolve: MessageResolver = m,
): SandboxTriggerSummary {
  const { target, sandboxes, defaultProfile } = input;
  if (target.mode === "local") {
    return {
      mode: "local",
      label: resolve(msg("Local")),
      isAwake: false,
      profile: null,
    };
  }
  if (target.mode === "new") {
    const profile = target.profile ?? defaultProfile ?? null;
    const customName = target.sandboxName?.trim();
    return {
      mode: "new",
      label:
        customName && customName.length > 0
          ? customName
          : profile
            ? resolve(msg`New (${{ profile }})`)
            : resolve(msg("New sandbox")),
      isAwake: false,
      profile,
    };
  }
  const selectedName = target.sandboxName?.trim() ?? "";
  const matched = selectedName ? sandboxes.find((entry) => entry.name === selectedName) : undefined;
  return {
    mode: "existing",
    label: matched?.name ?? (selectedName || resolve(msg("Select sandbox"))),
    isAwake: matched?.status === "awake",
    profile: matched?.profile ?? null,
  };
}

export function partitionConsolidatedTargets<
  TEnv extends { readonly environmentId: EnvironmentId; readonly isPrimary: boolean },
>(input: {
  readonly availableEnvironments: readonly TEnv[];
  readonly sandboxes: ReadonlyArray<SandboxEntry>;
  readonly matchConnectedEnvironment: (sandbox: SandboxEntry) => EnvironmentId | null;
  readonly isSandboxEnvironment?: (env: TEnv) => boolean;
}): {
  readonly machineEnvironments: readonly TEnv[];
  readonly sandboxConnectedEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly connectedEnvBySandboxName: ReadonlyMap<string, EnvironmentId>;
} {
  const connectedEnvBySandboxName = new Map<string, EnvironmentId>();
  const sandboxConnectedEnvironmentIds = new Set<EnvironmentId>();
  for (const sandbox of input.sandboxes) {
    const connectedEnvId = input.matchConnectedEnvironment(sandbox);
    if (connectedEnvId === null) continue;
    connectedEnvBySandboxName.set(sandbox.name, connectedEnvId);
    sandboxConnectedEnvironmentIds.add(connectedEnvId);
  }
  const machineEnvironments = input.availableEnvironments.filter(
    (env) =>
      env.isPrimary ||
      (!sandboxConnectedEnvironmentIds.has(env.environmentId) &&
        input.isSandboxEnvironment?.(env) !== true),
  );
  return {
    machineEnvironments,
    sandboxConnectedEnvironmentIds,
    connectedEnvBySandboxName,
  };
}

export type RunTargetTriggerKind = "machine" | "auto" | "sandbox-new" | "sandbox-existing";

export interface RunTargetTriggerSummary {
  readonly kind: RunTargetTriggerKind;
  readonly label: string;
  readonly machine: EnvironmentMachineKind;
  readonly isAwake: boolean;
  readonly hasStatusDot: boolean;
  readonly isHighlighted: boolean;
}

export function resolveRunTargetTriggerSummary(
  input: {
    readonly target: DraftSandboxTarget;
    readonly sandboxes: ReadonlyArray<SandboxEntry>;
    readonly defaultProfile: string | null;
    readonly activeEnvironment: {
      readonly label: string;
      readonly machine: EnvironmentMachineKind;
    } | null;
    readonly autoEnvironmentLabel?: string | undefined;
    readonly activeSandboxFromEnvironment?: SandboxEntry | null | undefined;
    readonly activeSandboxEnvironmentFallback?: { readonly label: string } | null | undefined;
  },
  resolve: MessageResolver = m,
): RunTargetTriggerSummary {
  const {
    target,
    sandboxes,
    defaultProfile,
    activeEnvironment,
    autoEnvironmentLabel,
    activeSandboxFromEnvironment,
    activeSandboxEnvironmentFallback,
  } = input;

  if (target.mode === "new") {
    const profile = target.profile ?? defaultProfile ?? null;
    const customName = target.sandboxName?.trim();
    const label =
      customName && customName.length > 0
        ? customName
        : profile
          ? resolve(msg`New · ${{ profile }}`)
          : resolve(msg("New sandbox"));
    return {
      kind: "sandbox-new",
      label,
      machine: "server",
      isAwake: false,
      hasStatusDot: false,
      isHighlighted: true,
    };
  }

  if (target.mode === "existing") {
    const selectedName = target.sandboxName?.trim() ?? "";
    const matched = selectedName
      ? sandboxes.find((entry) => entry.name === selectedName)
      : undefined;
    return {
      kind: "sandbox-existing",
      label: matched?.name ?? (selectedName || resolve(msg("Select sandbox"))),
      machine: "server",
      isAwake: matched?.status === "awake",
      hasStatusDot: selectedName.length > 0,
      isHighlighted: true,
    };
  }

  if (autoEnvironmentLabel) {
    return {
      kind: "auto",
      label: autoEnvironmentLabel,
      machine: activeEnvironment?.machine ?? "server",
      isAwake: false,
      hasStatusDot: false,
      isHighlighted: false,
    };
  }

  if (activeSandboxFromEnvironment) {
    return {
      kind: "sandbox-existing",
      label: activeSandboxFromEnvironment.name,
      machine: "server",
      isAwake: activeSandboxFromEnvironment.status === "awake",
      hasStatusDot: true,
      isHighlighted: true,
    };
  }

  if (activeSandboxEnvironmentFallback) {
    return {
      kind: "sandbox-existing",
      label: activeSandboxEnvironmentFallback.label,
      machine: "server",
      isAwake: true,
      hasStatusDot: true,
      isHighlighted: true,
    };
  }

  return {
    kind: "machine",
    label: activeEnvironment?.label ?? resolve(msg("This device")),
    machine: activeEnvironment?.machine ?? "server",
    isAwake: false,
    hasStatusDot: false,
    isHighlighted: false,
  };
}

export interface SandboxLaunchTriggerState {
  readonly phase: SandboxDispatchPhase;
  readonly sandboxName: string | null;
  readonly stageLabel: string;
  readonly mode: SandboxDispatchMode | null;
}

/** Formats live sandbox creation, waking, or connection status for the `"Run on"` trigger. */
export function resolveSandboxLaunchTriggerLabel(
  state: SandboxLaunchTriggerState,
  resolve: MessageResolver = m,
): { readonly label: string; readonly suffix: string | null; readonly tooltip: string } {
  const sandbox = state.sandboxName?.trim() || null;
  if (sandbox) {
    let suffix: string;
    switch (state.phase) {
      case "ensuring":
        suffix =
          state.mode === "new"
            ? resolve(msg("Creating…"))
            : state.mode === "wake"
              ? resolve(msg("Waking…"))
              : resolve(msg("Starting…"));
        break;
      case "connecting":
        suffix = resolve(msg("Connecting…"));
        break;
      case "opening_project":
        suffix = resolve(msg("Opening…"));
        break;
      case "waiting_auth":
        suffix = resolve(msg("Sign in…"));
        break;
      case "dispatching":
        suffix = resolve(msg("Sending…"));
        break;
      default:
        suffix = resolve(msg("Working…"));
        break;
    }
    const baseTooltip = `${sandbox} · ${suffix}`;
    return {
      label: sandbox,
      suffix,
      tooltip: state.stageLabel ? `${baseTooltip} · ${state.stageLabel}` : baseTooltip,
    };
  }
  const label =
    state.mode === "new"
      ? resolve(msg("Creating sandbox…"))
      : state.mode === "wake"
        ? resolve(msg("Waking sandbox…"))
        : resolve(msg("Starting sandbox…"));
  return {
    label,
    suffix: null,
    tooltip: state.stageLabel || label,
  };
}
