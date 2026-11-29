import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import {
  type EnvironmentId,
  type ProjectId,
  type ProviderDriverKind,
  type ProviderInstanceId,
  resolveProjectProviderInstanceEnabled,
  type ServerConfig,
} from "@t3tools/contracts";
import { msg } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";
import { loadBalancingWeight } from "../../lib/loadBalancingWeights";

export interface LoadBalancingMachine {
  readonly environmentId: EnvironmentId;
  /** The project's copy on this machine; null for a draft without a project. */
  readonly projectId: ProjectId | null;
  readonly connectionState: EnvironmentConnectionPhase | null;
  readonly serverConfig: Pick<ServerConfig, "providers" | "settings"> | null;
}

/** The machines a draft may be balanced onto, with the same rules as web. */
export function loadBalancingCandidates(input: {
  readonly machines: ReadonlyArray<LoadBalancingMachine>;
  readonly weights: Readonly<Record<string, number>>;
  /** Null while the draft's model is unknown: no provider is required then. */
  readonly provider: {
    readonly driver: ProviderDriverKind;
    readonly instanceId: ProviderInstanceId | null;
  } | null;
  readonly referencedEnvironmentIds: ReadonlyArray<EnvironmentId>;
}): EnvironmentId[] {
  const { provider } = input;
  return input.machines
    .filter(
      (machine) =>
        machine.connectionState === "connected" &&
        loadBalancingWeight(input.weights, machine.environmentId) > 0 &&
        input.referencedEnvironmentIds.every(
          (environmentId) => environmentId === machine.environmentId,
        ) &&
        (provider === null ||
          (machine.serverConfig?.providers.some(
            (candidate) =>
              (provider.instanceId === null || candidate.instanceId === provider.instanceId) &&
              candidate.driver === provider.driver &&
              (machine.serverConfig?.settings
                ? resolveProjectProviderInstanceEnabled(
                    machine.serverConfig.settings,
                    machine.projectId,
                    candidate.instanceId,
                  )
                : candidate.enabled) &&
              candidate.installed &&
              candidate.status !== "error" &&
              candidate.auth.status !== "unauthenticated" &&
              candidate.availability !== "unavailable",
          ) ??
            false)),
    )
    .map((machine) => machine.environmentId);
}

export type AutomaticEnvironmentMode = "auto" | "manual";

export interface AutomaticEnvironmentState {
  /** The draft follows load balancing: its control reads "Automatic". */
  readonly automatic: boolean;
  /** Load samples are wanted and the draft may still move. */
  readonly balancing: boolean;
  /**
   * The send samples the machines once more and moves the draft to the best one, so a
   * machine picked minutes earlier (a long dictation) is not used after it got busy.
   */
  readonly rechecksBeforeSend: boolean;
}

/**
 * Whether a new-task draft picks its machine by load. A draft opened for a
 * specific machine (a restored draft, a link, a pull request) keeps it, and so
 * does one whose attachments, branch, or worktree already belong to a machine.
 */
export function resolveAutomaticEnvironment(input: {
  readonly enabled: boolean;
  readonly mode: AutomaticEnvironmentMode | null;
  /** Opened for an existing draft, which keeps its machine unless the user picks Automatic. */
  readonly openedForDraft: boolean;
  readonly resolvedEnvironmentId: EnvironmentId | null;
  readonly hasAttachments: boolean;
  readonly hasWorkspaceChoice: boolean;
  readonly submitting: boolean;
}): AutomaticEnvironmentState {
  const mode = input.mode ?? (input.openedForDraft ? "manual" : "auto");
  const automatic = input.enabled && mode === "auto";
  // Attachments and a chosen worktree or pull request already belong to their machine.
  const movable = automatic && !input.hasAttachments && !input.hasWorkspaceChoice;
  return {
    automatic,
    balancing: movable && input.resolvedEnvironmentId === null && !input.submitting,
    rechecksBeforeSend: movable,
  };
}

/**
 * What a balancing draft does with the samples it has: move to the best fresh
 * machine as soon as one is known, and settle once every sample is in (on the
 * current machine when none qualified).
 */
export function nextAutomaticEnvironmentStep(input: {
  readonly balancing: boolean;
  readonly pending: boolean;
  readonly chosenEnvironmentId: EnvironmentId | null;
  readonly currentEnvironmentId: EnvironmentId | null;
}):
  | { readonly kind: "wait" }
  | { readonly kind: "move"; readonly environmentId: EnvironmentId }
  | { readonly kind: "settle"; readonly environmentId: EnvironmentId } {
  if (!input.balancing || input.currentEnvironmentId === null) return { kind: "wait" };
  if (
    input.chosenEnvironmentId !== null &&
    input.chosenEnvironmentId !== input.currentEnvironmentId
  )
    return { kind: "move", environmentId: input.chosenEnvironmentId };
  if (input.pending) return { kind: "wait" };
  return { kind: "settle", environmentId: input.currentEnvironmentId };
}

export function automaticEnvironmentLabel(
  input: {
    readonly automatic: boolean;
    readonly balancing: boolean;
    readonly pending: boolean;
    readonly environmentLabel: string;
  },
  resolve: MessageResolver = m,
): string {
  if (!input.automatic) return input.environmentLabel;
  return input.balancing && input.pending
    ? resolve(msg("Automatic · checking machines…"))
    : resolve(msg("Automatic · {machine}", { machine: input.environmentLabel }));
}
