import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";
import type {
  AuthMcpClientAccess,
  EnvironmentId,
  OrchestrationV2ThreadHandoff,
  OrchestrationV2TurnItem,
  ThreadHandoffOption,
} from "@t3tools/contracts";

import { errorDisplayMessage } from "./errors/translatable.ts";
import type { LinkableMachine } from "./linkRequest.ts";
import { threadRuntimeIsActive, type EnvironmentThreadShell } from "./state/models.ts";

export function handoffWorkState(
  thread:
    | Pick<EnvironmentThreadShell, "runtime" | "latestRun" | "runningSubagentCount">
    | null
    | undefined,
  canDefer: boolean,
  manual: boolean,
  resolve: M = mFallback,
) {
  const subagents = (thread?.runningSubagentCount ?? 0) > 0;
  const busy = threadRuntimeIsActive(thread?.runtime) || subagents;
  const queued = thread?.runtime?.status === "queued" || thread?.latestRun?.status === "queued";
  const blockedReason = queued
    ? resolve(msg("Send or remove queued messages before moving this thread."))
    : busy && !canDefer && (manual || subagents)
      ? resolve(msg("Wait for work to finish before moving this thread on this server."))
      : null;
  return { waiting: busy && blockedReason === null, blockedReason };
}

export const HANDOFF_PHASES = ["packing", "uploading", "importing"] as const;

export function handoffProgress(
  handoff: Extract<OrchestrationV2ThreadHandoff, { state: "departing" }>,
  resolve: M = mFallback,
): string {
  switch (handoff.phase) {
    case "packing":
      return resolve(msg("Preparing changes"));
    case "uploading":
      return resolve(msg("Sending files"));
    case "importing":
      return resolve(msg("Setting up the workspace"));
    case "confirming":
      return resolve(
        msg(
          "Waiting for confirmation. Keep both machines online. T3 Code will retry automatically.",
        ),
      );
    default:
      return resolve(msg("Preparing the move"));
  }
}

export type HandoffRequestItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "handoff_request" }
>;

export type HandoffRequestDisplay =
  | { readonly kind: "pending" }
  /** Inherited by a fork: only the thread that asked can move. */
  | { readonly kind: "pending-elsewhere"; readonly label: string }
  | { readonly kind: "answered"; readonly accepted: boolean; readonly label: string };

export function handoffRequestDisplay(
  item: Pick<HandoffRequestItem, "handoffStatus" | "acceptedLabel">,
  visibility: "local" | "inherited" | "synthetic",
  resolve: M = mFallback,
): HandoffRequestDisplay {
  switch (item.handoffStatus) {
    case "pending":
      return visibility === "local"
        ? { kind: "pending" }
        : { kind: "pending-elsewhere", label: resolve(msg("Waiting in the original thread")) };
    case "accepted":
      return {
        kind: "answered",
        accepted: true,
        label:
          item.acceptedLabel === undefined
            ? resolve(msg("Accepted"))
            : resolve(msg`Accepted for ${{ machine: item.acceptedLabel }}`),
      };
    case "declined":
      return { kind: "answered", accepted: false, label: resolve(msg("Declined")) };
    case "cancelled":
      return { kind: "answered", accepted: false, label: resolve(msg("Closed")) };
  }
}

/** What a link made from the move card lets agents here do there, until the user picks. */
export const HANDOFF_LINK_DEFAULT_ACCESS: AuthMcpClientAccess = "approval-required";

/**
 * Machines the thread's environment has no link to yet, which this client is connected to and
 * knows an address for: it can link them and then move the thread there. Whether its session
 * there may create the link is the caller's check.
 */
const handoffLinkCandidates = (
  machines: ReadonlyArray<LinkableMachine>,
): ReadonlyArray<LinkableMachine> =>
  machines.filter((machine) => !machine.linked && machine.connected && machine.urls.length > 0);

/** Keep the selected machine visible even if its project check fails or it needs a new link. */
export function handoffDestinations(
  destinations: ReadonlyArray<ThreadHandoffOption & { readonly inspectionError?: unknown }>,
  machines: ReadonlyArray<LinkableMachine>,
  wanted: EnvironmentId | null | undefined,
  request: HandoffRequestItem | undefined,
  resolve: M,
) {
  const options = destinations.map((option) =>
    "inspectionError" in option
      ? {
          ...option,
          reason:
            errorDisplayMessage(option.inspectionError, resolve) ??
            resolve(msg("Could not load projects.")),
        }
      : option,
  );
  const candidates = handoffLinkCandidates(machines);
  const unlinked = candidates.filter(
    (machine) => !options.some((option) => option.environmentId === machine.environmentId),
  );
  const selected =
    wanted ??
    (request === undefined && options.length + unlinked.length === 1
      ? (options[0] ?? unlinked[0])?.environmentId
      : undefined);
  const chosen = options.find((option) => option.environmentId === selected);
  const needsLink =
    chosen === undefined || chosen.replaceLinkedAt
      ? candidates.find((machine) => machine.environmentId === selected)
      : undefined;
  const blocked =
    chosen !== undefined && chosen.reason !== null && !chosen.projectSelectionRequired;
  const projectId =
    selected !== undefined && request?.environmentId === selected ? request.projectId : undefined;
  return { choices: [...options, ...unlinked], chosen, needsLink, blocked, projectId };
}

export function handoffActionLabel(
  {
    submitting,
    chosen,
    toLink,
    clone,
  }: {
    readonly submitting: "linking" | "moving" | "declining" | null;
    readonly chosen: ThreadHandoffOption | undefined;
    readonly toLink: LinkableMachine | undefined;
    readonly clone: boolean;
  },
  resolve: M = mFallback,
): string {
  if (submitting === "linking") return resolve(msg("Linking…"));
  if (submitting === "moving") return resolve(msg("Starting move…"));
  if (chosen?.checking) return resolve(msg("Checking project…"));
  if (clone)
    return toLink
      ? resolve(msg("Add project, link and move"))
      : resolve(msg("Add project and move"));
  if (toLink)
    return chosen?.replaceLinkedAt
      ? resolve(msg("Relink and move"))
      : resolve(msg("Link and move"));
  return chosen ? resolve(msg`Move to ${{ machine: chosen.label }}`) : resolve(msg("Move thread"));
}
