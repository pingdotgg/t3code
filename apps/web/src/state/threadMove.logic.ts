import {
  linkOriginIsFenced,
  type OrchestrationV2LinkOrigin,
  type OrchestrationV2ThreadHandoff,
} from "@t3tools/contracts/orchestrationV2";
import { type EnvironmentId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import { type EnvironmentMachineKind, type ScopedThreadRef } from "@t3tools/contracts/environment";
import { type ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { type SandboxProfileInfo } from "@t3tools/contracts/sandbox";
import { resolveEffectiveDefaultProfile } from "@t3tools/client-runtime/state/sandbox-logic";
import { msg, mSource } from "gt-react";

import type { MessageResolver } from "../i18n/messages";
import type { SandboxSleepState } from "./sandbox.logic";

export type ThreadMovePhase =
  | "idle"
  | "preparing-destination"
  | "exporting"
  | "transferring"
  | "importing"
  | "finalizing"
  | "error";

export interface ThreadMoveNewSandboxTargetInput {
  readonly threadRef: ScopedThreadRef;
  readonly sandboxHostEnvironmentId: EnvironmentId;
  readonly profile?: string | null | undefined;
  readonly repo?: string | undefined;
  readonly preferredProvider?: ProviderDriverKind | undefined;
}

export interface ThreadMoveEnvironmentTargetInput {
  readonly threadRef: ScopedThreadRef;
  readonly targetEnvironmentId: EnvironmentId;
  readonly targetLabel: string;
  readonly targetProjectId: ProjectId | null;
  readonly preferredProvider?: ProviderDriverKind | undefined;
}

export type ThreadMoveRetryInput =
  | { readonly kind: "new-sandbox"; readonly input: ThreadMoveNewSandboxTargetInput }
  | { readonly kind: "environment"; readonly input: ThreadMoveEnvironmentTargetInput };

export interface ThreadMoveState {
  readonly phase: ThreadMovePhase;
  readonly stageDetail: string | null;
  readonly targetLabel: string;
  readonly targetEnvironmentId: EnvironmentId | null;
  readonly sandboxName: string | null;
  readonly logs: ReadonlyArray<string>;
  readonly errorMessage: string | null;
  readonly canCancel: boolean;
  readonly retryInput: ThreadMoveRetryInput | null;
}

export const IDLE_THREAD_MOVE_STATE: ThreadMoveState = {
  phase: "idle",
  stageDetail: null,
  targetLabel: "",
  targetEnvironmentId: null,
  sandboxName: null,
  logs: [],
  errorMessage: null,
  canCancel: false,
  retryInput: null,
};

export function isThreadMoveBusy(state: Pick<ThreadMoveState, "phase">): boolean {
  return state.phase !== "idle" && state.phase !== "error";
}

export interface ThreadMoveCandidateEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly machineKind: EnvironmentMachineKind;
  readonly projectId: ProjectId | null;
  readonly isSandbox: boolean;
  readonly isLocal: boolean;
  readonly connected: boolean;
  readonly canOperate: boolean;
  readonly supportsClientHandoff: boolean;
}

export interface ThreadMoveTargetEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly machineKind: EnvironmentMachineKind;
  readonly projectId: ProjectId | null;
  readonly isLocal: boolean;
  readonly needsAddProject: boolean;
  readonly disabledReason: string | null;
}

export interface ThreadMoveNewSandboxOption {
  readonly hostEnvironmentId: EnvironmentId;
  readonly profiles: ReadonlyArray<SandboxProfileInfo>;
  readonly defaultProfile: string | null;
  readonly disabledReason: string | null;
}

export interface ActiveThreadMoveTargets {
  readonly showDeviceMenu: boolean;
  readonly sourceBlockedReason: string | null;
  readonly newSandbox: ThreadMoveNewSandboxOption | null;
  readonly environments: ReadonlyArray<ThreadMoveTargetEnvironment>;
  readonly canContinueElsewhere: boolean;
}

export interface ResolveActiveThreadMoveTargetsInput {
  readonly isServerThread: boolean;
  readonly environmentId: EnvironmentId;
  readonly isArchived: boolean;
  readonly isRunning: boolean;
  readonly hasRunningSubagents: boolean;
  readonly handoff: OrchestrationV2ThreadHandoff | null | undefined;
  readonly linkOrigin: OrchestrationV2LinkOrigin | null | undefined;
  readonly canOperateSource: boolean;
  /** `null` while the source environment's server config has not been received yet. */
  readonly sourceSupportsClientHandoff: boolean | null;
  readonly isSandboxEnvironment: boolean;
  readonly sandboxSleepState: SandboxSleepState | null | undefined;
  readonly isGitRepo: boolean;
  readonly sandboxHostEnvironmentId: EnvironmentId | null;
  readonly sandboxHostConnected: boolean;
  readonly sandboxCliAvailable: boolean | null | undefined;
  readonly sandboxProfiles: ReadonlyArray<SandboxProfileInfo>;
  readonly statusDefaultProfile: string | null;
  readonly preferredDefaultProfile?: string | null | undefined;
  readonly availableEnvironments: ReadonlyArray<ThreadMoveCandidateEnvironment>;
  readonly canContinueElsewhere: boolean;
  readonly isBusy: boolean;
}

export function resolveActiveThreadMoveTargets(
  input: ResolveActiveThreadMoveTargetsInput,
  resolve: MessageResolver = mSource,
): ActiveThreadMoveTargets {
  if (!input.isServerThread) {
    return {
      showDeviceMenu: false,
      sourceBlockedReason: null,
      newSandbox: null,
      environments: [],
      canContinueElsewhere: false,
    };
  }

  const sleepingSourceSandbox = input.isSandboxEnvironment && input.sandboxSleepState === "asleep";

  let sourceBlockedReason: string | null = null;
  if (input.sandboxSleepState === "deleted") {
    sourceBlockedReason = resolve(msg("This sandbox has been deleted."));
  } else if (input.sourceSupportsClientHandoff === false) {
    sourceBlockedReason = resolve(msg("Update this environment to move threads."));
  } else if (input.sourceSupportsClientHandoff === null && !sleepingSourceSandbox) {
    sourceBlockedReason = resolve(msg("Connect to this environment to move threads."));
  } else if (!input.canOperateSource) {
    sourceBlockedReason = resolve(msg("This connection cannot move threads."));
  } else if (input.isArchived) {
    sourceBlockedReason = resolve(msg("Unarchive this thread before moving it."));
  } else if (input.linkOrigin && linkOriginIsFenced(input.linkOrigin)) {
    sourceBlockedReason = resolve(msg("Adopt this thread before moving it."));
  } else if (
    input.handoff?.state === "pending" ||
    input.handoff?.state === "departing" ||
    input.handoff?.state === "departed"
  ) {
    sourceBlockedReason = resolve(msg("This thread has already been moved."));
  } else if (input.isRunning) {
    sourceBlockedReason = resolve(msg("Stop the active run before moving this thread."));
  } else if (input.hasRunningSubagents) {
    sourceBlockedReason = resolve(msg("Wait for running subagents to finish before moving."));
  }

  const busyReason = input.isBusy ? resolve(msg("A move is already in progress.")) : null;

  const newSandbox: ThreadMoveNewSandboxOption | null =
    !input.isSandboxEnvironment &&
    input.sandboxHostEnvironmentId !== null &&
    input.sandboxCliAvailable === true
      ? {
          hostEnvironmentId: input.sandboxHostEnvironmentId,
          profiles: input.sandboxProfiles,
          defaultProfile: resolveEffectiveDefaultProfile(
            input.sandboxProfiles,
            input.statusDefaultProfile,
            input.preferredDefaultProfile,
          ),
          disabledReason:
            sourceBlockedReason ??
            (!input.sandboxHostConnected
              ? resolve(msg("Connect to the sandbox host to create a sandbox."))
              : !input.isGitRepo
                ? resolve(msg("Sandboxes require a Git repository."))
                : busyReason),
        }
      : null;

  const environments: Array<ThreadMoveTargetEnvironment> = input.availableEnvironments
    .filter(
      (candidate) =>
        candidate.environmentId !== input.environmentId &&
        !candidate.isSandbox &&
        candidate.connected &&
        candidate.canOperate &&
        candidate.supportsClientHandoff,
    )
    .map((candidate) => ({
      environmentId: candidate.environmentId,
      label: candidate.label,
      machineKind: candidate.machineKind,
      projectId: candidate.projectId,
      isLocal: candidate.isLocal,
      needsAddProject: candidate.projectId === null,
      disabledReason: sourceBlockedReason ?? busyReason,
    }))
    .toSorted((left, right) => {
      if (left.isLocal !== right.isLocal) {
        return left.isLocal ? -1 : 1;
      }
      return left.label.localeCompare(right.label);
    });

  const showDeviceMenu =
    newSandbox !== null || environments.length > 0 || input.canContinueElsewhere || input.isBusy;

  return {
    showDeviceMenu,
    sourceBlockedReason,
    newSandbox,
    environments,
    canContinueElsewhere: input.canContinueElsewhere,
  };
}
