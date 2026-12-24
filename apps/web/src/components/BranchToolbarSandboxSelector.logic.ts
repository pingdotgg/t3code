import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import type { SandboxEntry } from "@t3tools/contracts/sandbox";
import {
  normalizeRepoIdentifier,
  rankSandboxesForProject,
  repoMatchesSandbox,
  resolveEffectiveDefaultProfile,
  resolveEffectiveProfile,
  sandboxNameProblem,
} from "@t3tools/client-runtime/state/sandbox-logic";
import { displaySandboxName, type SandboxNameScript } from "@t3tools/shared/sandbox/sandboxNames";
import { msg, mSource } from "gt-react";

import type { DraftSandboxTarget } from "../composerDraftStore";
import { displaySandboxLabel } from "../state/sandbox.logic";
import type { MessageResolver } from "../i18n/messages";
import type { SandboxDispatchMode, SandboxDispatchPhase } from "./chat/SandboxSetupBanner";

export {
  normalizeRepoIdentifier,
  rankSandboxesForProject,
  repoMatchesSandbox,
  resolveEffectiveDefaultProfile,
  resolveEffectiveProfile,
};

const DEFAULT_DRAFT_SANDBOX_TARGET: DraftSandboxTarget = {
  mode: "local",
};

export function normalizeDraftSandboxTarget(
  target: DraftSandboxTarget | undefined,
): DraftSandboxTarget {
  return target ?? DEFAULT_DRAFT_SANDBOX_TARGET;
}

export function validateDraftSandboxName(
  name: string,
  resolve: MessageResolver = mSource,
): string | null {
  const problem = sandboxNameProblem(name);
  if (problem === "too-long") {
    return resolve(msg("Sandbox name must be 31 characters or fewer."));
  }
  if (problem === "invalid") {
    return resolve(
      msg("Use lowercase letters, numbers, and hyphens (start and end with a letter or number)."),
    );
  }
  return null;
}

export function resolveDefaultRunTargetPanelView(input: {
  readonly sandboxCliAvailable?: boolean | null | undefined;
  readonly targetKind?: RunTargetTriggerKind | undefined;
}): "new" | "targets" {
  if (input.sandboxCliAvailable === false) return "targets";
  if (input.targetKind === "sandbox-existing") return "targets";
  return "new";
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
  resolve: MessageResolver = mSource,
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

export function githubSlug(repo: string): string | null {
  const slug = repo
    .trim()
    .replace(/^(?:git@github\.com:|https?:\/\/github\.com\/|ssh:\/\/git@github\.com\/)/i, "")
    .replace(/\/$/, "")
    .replace(/\.git$/i, "");
  return /^[\w.-]+\/[\w.-]+$/.test(slug) && !slug.split("/").some((part) => /^\.+$/.test(part))
    ? slug
    : null;
}

export function partitionConsolidatedTargets<
  TEnv extends {
    readonly environmentId: EnvironmentId;
    readonly isPrimary: boolean;
    readonly label: string;
  },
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
  const machines: TEnv[] = [];
  const sandboxMachines: TEnv[] = [];
  for (const env of input.availableEnvironments) {
    const sandbox = input.isSandboxEnvironment?.(env);
    if (!env.isPrimary && (sandboxConnectedEnvironmentIds.has(env.environmentId) || sandbox)) {
      continue;
    }
    if (sandbox || /^sbx(?:-|\s)/i.test(env.label.trim())) {
      sandboxMachines.push(env);
    } else {
      machines.push(env);
    }
  }
  return {
    machineEnvironments: [...machines, ...sandboxMachines],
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
    readonly sandboxNameScript: SandboxNameScript;
  },
  resolve: MessageResolver = mSource,
): RunTargetTriggerSummary {
  const {
    target,
    sandboxes,
    defaultProfile,
    activeEnvironment,
    autoEnvironmentLabel,
    activeSandboxFromEnvironment,
    activeSandboxEnvironmentFallback,
    sandboxNameScript,
  } = input;

  if (target.mode === "new") {
    const profile = target.profile ?? defaultProfile ?? null;
    const customName = target.sandboxName?.trim();
    const label =
      customName && customName.length > 0
        ? displaySandboxName(customName, sandboxNameScript)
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
      label: selectedName
        ? displaySandboxName(matched?.name ?? selectedName, sandboxNameScript)
        : resolve(msg("Select sandbox")),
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
      label: displaySandboxName(activeSandboxFromEnvironment.name, sandboxNameScript),
      machine: "server",
      isAwake: activeSandboxFromEnvironment.status === "awake",
      hasStatusDot: true,
      isHighlighted: true,
    };
  }

  if (activeSandboxEnvironmentFallback) {
    return {
      kind: "sandbox-existing",
      label: displaySandboxLabel(activeSandboxEnvironmentFallback.label, sandboxNameScript),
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
  sandboxNameScript: SandboxNameScript,
  resolve: MessageResolver = mSource,
): { readonly label: string; readonly suffix: string | null; readonly tooltip: string } {
  const sandboxName = state.sandboxName?.trim() || null;
  const sandbox = sandboxName ? displaySandboxName(sandboxName, sandboxNameScript) : null;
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
