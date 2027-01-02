import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";
import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { THREAD_HANDOFF_NOT_ANSWERING } from "@t3tools/contracts/rpc";

import type { LinkableMachine } from "./linkRequest.ts";
import type { EnvironmentProject } from "./state/models.ts";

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
  resolve: M = mSource,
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

export const LEAVE_DIRTY_TRACKED_REPOSITORIES_LABEL = msg(
  "Move anyway and leave these changes behind",
);

export const RECHECK_DIRTY_TRACKED_REPOSITORIES_LABEL = msg("Check again");

export function dirtyTrackedRepositoriesKey(repositories: ReadonlyArray<string>): string | null {
  return repositories.length === 0 ? null : JSON.stringify(repositories);
}

export function dirtyTrackedRepositoriesNotice(
  repositories: ReadonlyArray<string>,
  resolve: M = mSource,
): string {
  return resolve(
    msg`Uncommitted changes in ${{ repositories: repositories.join(", ") }} will stay on this machine.`,
  );
}

/**
 * Machines the thread's environment has no link to yet, which this client is connected to and
 * knows an address for: it can link them and then move the thread there. Whether its session
 * there may create the link is the caller's check.
 */
export const handoffLinkCandidates = (
  machines: ReadonlyArray<LinkableMachine>,
): ReadonlyArray<LinkableMachine> =>
  machines.filter((machine) => !machine.linked && machine.connected && machine.urls.length > 0);

/**
 * The machine the card starts on: the user's pick, else the agent's suggestion, while it can
 * take the thread. With neither the choice starts blank, since the card may also offer machines
 * to link.
 */
export const handoffRequestTarget = <
  Option extends {
    readonly environmentId: EnvironmentId;
    readonly reason: string | null;
    readonly projectSelectionRequired?: boolean;
  },
>(
  options: ReadonlyArray<Option>,
  wanted: EnvironmentId | null | undefined,
): Option | undefined =>
  options.find(
    (option) =>
      option.environmentId === wanted &&
      (option.reason === null || option.projectSelectionRequired),
  );

/** Whether a machine only missed its probe, so asking again may make it available. */
export const handoffOptionUnanswered = (option: { readonly reason: string | null }): boolean =>
  option.reason === THREAD_HANDOFF_NOT_ANSWERING;

/** Projects there that can receive a Git checkout. The No project folder is not a repository. */
export const handoffTargetProjects = (
  projects: ReadonlyArray<EnvironmentProject>,
  targetId: EnvironmentId | undefined,
): ReadonlyArray<EnvironmentProject> =>
  projects.filter((project) => project.environmentId === targetId && !project.isScratch);
