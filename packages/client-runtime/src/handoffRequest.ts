import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";
import type {
  AuthMcpClientAccess,
  EnvironmentId,
  OrchestrationV2TurnItem,
  OrchestrationV2ThreadHandoff,
  ProjectId,
  ScopedThreadRef,
  ThreadHandoffOption,
  ThreadHandoffProvisionPreview,
  ThreadHandoffStartInput,
} from "@t3tools/contracts";

import * as Cause from "effect/Cause";
import type { AsyncResult } from "effect/reactivity";
import { errorDisplayMessage } from "./errors/translatable.ts";
import type { EnvironmentProject } from "./state/models.ts";
import type { LinkableMachine } from "./linkRequest.ts";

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
export const handoffLinkCandidates = (
  machines: ReadonlyArray<LinkableMachine>,
): ReadonlyArray<LinkableMachine> =>
  machines.filter((machine) => !machine.linked && machine.connected && machine.urls.length > 0);

/**
 * The machine the card starts on: the user's pick, else the agent's suggestion, while it can
 * take the thread. With neither the choice starts blank, since the card may also offer machines
 * to link.
 */
export const handoffRequestTarget = (
  options: ReadonlyArray<ThreadHandoffOption>,
  wanted: EnvironmentId | null | undefined,
) =>
  options.find(
    (option) => option.environmentId === wanted && handoffTargetMode(option) !== "disabled",
  );

export function handoffTargetMode(
  option: Pick<ThreadHandoffOption, "reason" | "projectSelectionRequired" | "canProvisionProject">,
) {
  if (option.canProvisionProject || option.projectSelectionRequired) return "project";
  return option.reason === null ? "move" : "disabled";
}

export interface HandoffRequestSelection {
  readonly item: Pick<HandoffRequestItem, "id" | "environmentId" | "projectId">;
  readonly toLink: Pick<LinkableMachine, "environmentId" | "label"> | undefined;
  readonly access: AuthMcpClientAccess;
}

export function handoffProjectSelection(input: {
  readonly threadRef: ScopedThreadRef;
  readonly chosen: ThreadHandoffOption | undefined;
  readonly request?: HandoffRequestSelection | undefined;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly repositoryKey?: string | undefined;
  readonly picked?:
    | { readonly environmentId: EnvironmentId; readonly projectId: ProjectId }
    | undefined;
}) {
  const { chosen, request, picked, repositoryKey } = input;
  const target = request?.toLink ?? chosen;
  const targetId = target?.environmentId;
  const mode = chosen && handoffTargetMode(chosen);
  const start =
    target && mode !== "disabled"
      ? {
          threadId: input.threadRef.threadId,
          environmentId: target.environmentId,
          ...(request ? { turnItemId: request.item.id } : {}),
        }
      : undefined;
  // A suggestion or stale local match must not bypass the destination's folder check.
  const provision = chosen?.canProvisionProject === true;
  const suggested =
    !provision && request?.item.environmentId === targetId ? request?.item.projectId : undefined;
  const needsProject =
    suggested === undefined && (request?.toLink !== undefined || mode === "project");
  const synced = needsProject
    ? input.projects.filter((project) => project.environmentId === targetId)
    : [];
  const choices = needsProject ? chosen?.projectChoices : undefined;
  const candidates = choices
    ? [...choices, ...synced.filter((project) => !choices.some(({ id }) => id === project.id))]
    : synced;
  const matches =
    !provision && repositoryKey && !choices
      ? synced.filter((project) => project.repositoryIdentity?.canonicalKey === repositoryKey)
      : [];
  const project =
    candidates.find(
      (candidate) => picked?.environmentId === targetId && picked?.projectId === candidate.id,
    ) ?? (matches.length === 1 ? matches[0] : undefined);
  return {
    threadRef: input.threadRef,
    target,
    start,
    request,
    candidates,
    project,
    projectId: project?.id ?? suggested,
    needsProject,
    previewTargetId: provision && !project ? targetId : undefined,
    reason: chosen?.reason,
  };
}

export type HandoffProjectSelection = ReturnType<typeof handoffProjectSelection>;

type HandoffAction = {
  readonly label: string;
  readonly note?: string;
  readonly error?: string;
  readonly chooseFolder?: boolean;
  readonly showPicker?: boolean;
} & (
  | { readonly kind: "move"; readonly input: ThreadHandoffStartInput }
  | { readonly kind: "folder" | "link" | "disabled" }
);

/** A null preview means this session cannot provision. A pending one never authorizes a move. */
export function handoffAction(
  selection: HandoffProjectSelection,
  canChooseFolder: boolean,
  preview: AsyncResult.AsyncResult<ThreadHandoffProvisionPreview, unknown> | null,
  resolve: M = mFallback,
): HandoffAction {
  const { start, target, request, projectId, needsProject } = selection;
  if (!start || !target) return { kind: "disabled", label: resolve(msg("Move thread")) };
  const machine = target.label;
  const label = request ? resolve(msg("Move")) : resolve(msg`Move to ${{ machine }}`);
  if (!needsProject || projectId !== undefined) {
    return {
      kind: "move",
      showPicker: needsProject,
      label: request?.toLink ? resolve(msg("Link and move")) : label,
      input: projectId === undefined ? start : { ...start, projectId },
    };
  }
  if (request?.toLink && request.access === "full-access" && preview !== null) {
    return { kind: "link", showPicker: true, label: resolve(msg("Link and check folder")) };
  }
  let error: string | undefined;
  if (selection.previewTargetId !== undefined && preview !== null) {
    if (preview.waiting || preview._tag === "Initial") {
      return {
        kind: "disabled",
        label,
        note: resolve(msg`Checking clone folder on ${{ machine }}…`),
      };
    }
    if (preview._tag === "Success") {
      const {
        action,
        repository,
        repositoryRoot,
        workspaceRoot,
        subdirectory,
        projectId: found,
      } = preview.value;
      if (action !== "existing") {
        const provisionProject = {
          action,
          repository,
          workspaceRoot,
          ...(subdirectory ? { subdirectory } : {}),
        };
        return {
          kind: "move",
          input: { ...start, provisionProject },
          chooseFolder: canChooseFolder,
          ...(action === "clone"
            ? {
                label: request
                  ? resolve(msg("Clone and move"))
                  : resolve(msg`Clone and move to ${{ machine }}`),
                note:
                  repositoryRoot === workspaceRoot
                    ? resolve(msg`Clones ${{ repository }} into ${{ workspaceRoot }}`)
                    : resolve(
                        msg`Clones ${{ repository }} into ${{ repositoryRoot }} and opens ${{ workspaceRoot }}`,
                      ),
              }
            : {
                label: request
                  ? resolve(msg("Add and move"))
                  : resolve(msg`Add and move to ${{ machine }}`),
                note: resolve(msg`Uses existing checkout at ${{ workspaceRoot }}`),
              }),
        };
      }
      if (found !== null) {
        return {
          kind: "move",
          label,
          input: { ...start, projectId: found },
          chooseFolder: canChooseFolder,
          note: resolve(msg`Uses existing project at ${{ workspaceRoot }}`),
        };
      }
    }
    error =
      (preview._tag === "Failure"
        ? errorDisplayMessage(Cause.squash(preview.cause), resolve)
        : null) ?? resolve(msg`Could not check the clone folder on ${{ machine }}.`);
  }
  const fallback =
    error !== undefined
      ? { error }
      : !canChooseFolder && selection.candidates.length === 0
        ? { note: selection.reason ?? resolve(msg("No project is available on this machine.")) }
        : {};
  return canChooseFolder
    ? { kind: "folder", showPicker: true, label: resolve(msg("Add project and move")), ...fallback }
    : { kind: "disabled", showPicker: true, label, ...fallback };
}

export function handoffProgress(
  handoff: Extract<OrchestrationV2ThreadHandoff, { state: "pending" | "departing" }>,
  resolve: M = mFallback,
) {
  const { label: machine, provisionProject } = handoff;
  if (handoff.state === "pending") {
    const title = !provisionProject
      ? resolve(msg`Moving to ${{ machine }} when this turn ends`)
      : provisionProject.action === "clone"
        ? resolve(msg`Waiting to clone and move to ${{ machine }}…`)
        : resolve(msg`Waiting to add the project and move to ${{ machine }}…`);
    return { title, canCancel: true };
  }
  const title = !provisionProject
    ? resolve(msg`Moving to ${{ machine }}…`)
    : provisionProject.action === "clone"
      ? resolve(msg`Cloning ${{ repository: provisionProject.repository }} on ${{ machine }}…`)
      : resolve(msg`Adding ${{ repository: provisionProject.repository }} on ${{ machine }}…`);
  return { title, canCancel: handoff.confirmingImport !== true };
}
