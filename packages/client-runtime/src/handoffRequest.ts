import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";
import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ThreadHandoff,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { PeerLinkCreateInput, PeerLinkName } from "@t3tools/contracts/peerLink";
import type { ThreadHandoffOption, ThreadHandoffProjectChoice } from "@t3tools/contracts/rpc";
import { projectsWithRepository } from "@t3tools/shared/repositoryProjects";
import * as DateTime from "effect/DateTime";
import * as Result from "effect/Result";

import { linkBatchFailureLabel, linkWithMintedCode } from "./linkBatch.ts";
import type { LinkableMachine } from "./linkRequest.ts";
import type { EnvironmentProject, EnvironmentThreadShell } from "./state/models.ts";
import { type AtomCommandResult, squashAtomCommandFailure } from "./state/runtime.ts";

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

/** Where a thread is headed while its move waits or runs, or null. */
export const threadMovingLabel = (
  handoff: OrchestrationV2ThreadHandoff | null | undefined,
  resolve: M = mSource,
): string | null =>
  handoff?.state === "pending"
    ? resolve(msg`Moves to ${{ machine: handoff.label }} when done`)
    : handoff?.state === "departing"
      ? resolve(msg`Moving to ${{ machine: handoff.label }}…`)
      : null;

/** What a link made from the move card lets agents here do there, until the user picks. */
export const HANDOFF_LINK_DEFAULT_ACCESS: AuthMcpClientAccess = "approval-required";

/** A machine the move picker lists. */
export interface HandoffMachine {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  /** Set when the thread's machine has no link to it yet, so the move links them first. */
  readonly toLink: LinkableMachine | null;
}

/**
 * The machines a thread can go to: the ones its machine links to, then those this client can link
 * it to. Empty until `links` is known, since linking a linked machine again replaces its token.
 */
export function handoffMachines(
  links: ReadonlyArray<PeerLinkName> | undefined,
  known: ReadonlyArray<LinkableMachine>,
  mayLink: (environmentId: EnvironmentId) => boolean,
): ReadonlyArray<HandoffMachine> {
  if (links === undefined) return [];
  const linked = new Set(links.map((link) => link.environmentId));
  return [
    ...links.map(({ environmentId, label }) => ({
      environmentId,
      label: known.find((machine) => machine.environmentId === environmentId)?.label ?? label,
      toLink: null,
    })),
    ...known.flatMap((machine) =>
      !linked.has(machine.environmentId) &&
      machine.connected &&
      machine.urls.length > 0 &&
      mayLink(machine.environmentId)
        ? [{ environmentId: machine.environmentId, label: machine.label, toLink: machine }]
        : [],
    ),
  ];
}

/** The machine picked or suggested. With neither, the only linked one, else the only one. */
export function handoffMachine(
  machines: ReadonlyArray<HandoffMachine>,
  wanted: EnvironmentId | null | undefined,
): HandoffMachine | undefined {
  if (wanted != null) return machines.find((machine) => machine.environmentId === wanted);
  const linked = machines.filter((machine) => machine.toLink === null);
  const choices = linked.length > 0 ? linked : machines;
  return choices.length === 1 ? choices[0] : undefined;
}

/** What the thread's machine said about the chosen one, and what the move still needs. */
export interface HandoffCheck {
  readonly option: ThreadHandoffOption | undefined;
  readonly checking: boolean;
  /** The project the agent named, which holds only for the machine it suggested. */
  readonly suggestedProject: ProjectId | undefined;
  readonly needsProject: boolean;
}

export function handoffCheck(input: {
  readonly chosen: HandoffMachine | undefined;
  readonly answer: {
    readonly options: ReadonlyArray<ThreadHandoffOption>;
    readonly scratch?: boolean | undefined;
  } | null;
  readonly request: Pick<HandoffRequestItem, "environmentId" | "projectId"> | undefined;
}): HandoffCheck {
  const { chosen, answer, request } = input;
  // Linking replaces an expired link, so what that one was refused for does not count.
  const option = chosen?.toLink
    ? undefined
    : answer?.options.find((candidate) => candidate.environmentId === chosen?.environmentId);
  const suggestedProject =
    chosen !== undefined && chosen.environmentId === request?.environmentId
      ? request.projectId
      : undefined;
  return {
    option,
    // An answer from before the machine was linked has no option for it; a new one is on its way.
    checking: answer === null || (chosen?.toLink === null && option === undefined),
    suggestedProject,
    needsProject:
      answer !== null &&
      suggestedProject === undefined &&
      (chosen?.toLink ? answer.scratch !== true : option?.projectSelectionRequired === true),
  };
}

/**
 * The destination's project for a move that needs one: the user's pick, else the only project there
 * with this repository. `choices` is empty when there is nothing to ask, and `missing` says that no
 * project there has the repository, so it could be cloned.
 */
export function handoffProject(input: {
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly source: Pick<EnvironmentProject, "repositoryIdentity"> | null;
  readonly targetId: EnvironmentId | undefined;
  readonly needsProject: boolean;
  /** The matches the server named, when there were several. */
  readonly named: ReadonlyArray<ThreadHandoffProjectChoice> | undefined;
  readonly picked:
    | { readonly environmentId: EnvironmentId; readonly projectId: ProjectId }
    | undefined;
}): {
  readonly project: ThreadHandoffProjectChoice | undefined;
  readonly choices: ReadonlyArray<ThreadHandoffProjectChoice>;
  readonly missing: boolean;
} {
  const { targetId, named, picked } = input;
  const synced = input.projects.filter((project) => project.environmentId === targetId);
  const key = input.source?.repositoryIdentity?.canonicalKey;
  const matches = key && !named ? projectsWithRepository(synced, key) : [];
  const choices = named
    ? [...named, ...synced.filter((project) => !named.some(({ id }) => id === project.id))]
    : synced;
  const chosen =
    picked?.environmentId === targetId
      ? choices.find((choice) => choice.id === picked?.projectId)
      : undefined;
  // The pick outlives the question: a link made elsewhere can leave the server one match.
  if (!input.needsProject) {
    return { project: chosen, choices: chosen ? choices : [], missing: false };
  }
  const only = matches.length === 1 ? matches[0] : undefined;
  // The pick stands, and stays in view, when the other matches go away.
  const project = chosen ?? only;
  return {
    project,
    choices: only !== undefined && project === only ? [] : choices,
    missing: project === undefined && named === undefined && matches.length === 0,
  };
}

/** Whether the move can start, what to say about the chosen machine, and what the button does. */
export function handoffAction(
  input: {
    readonly chosen: HandoffMachine | undefined;
    readonly check: HandoffCheck;
    /** Asking about the machine failed; the caller shows why. */
    readonly failed: boolean;
    readonly project: {
      readonly projectId: ProjectId | undefined;
      readonly canClone: boolean;
      readonly canPick: boolean;
    };
    /** The thread still works, so the move waits. */
    readonly waits: boolean;
  },
  resolve: M = mSource,
): {
  readonly ready: boolean;
  readonly note: string | null;
  readonly label: string;
  readonly projectId: ProjectId | undefined;
} {
  const { chosen, check, project } = input;
  const reason = check.option?.reason ?? null;
  const ready =
    chosen !== undefined &&
    !check.checking &&
    (check.needsProject
      ? project.projectId !== undefined || project.canClone
      : reason === null ||
        (check.suggestedProject !== undefined && check.option?.projectSelectionRequired === true));
  return {
    ready,
    note:
      chosen === undefined
        ? null
        : check.checking
          ? input.failed
            ? null
            : resolve(msg`Checking ${{ machine: chosen.label }}…`)
          : reason !== null && (!ready || project.canClone)
            ? reason
            : !ready && !project.canPick
              ? resolve(msg("No project is available on this machine."))
              : input.waits
                ? resolve(msg("The thread is working. It moves once that work finishes."))
                : null,
    // Linking comes first. The clone then has a screen of its own.
    label: chosen?.toLink
      ? resolve(msg("Link and move"))
      : project.canClone
        ? resolve(msg("Add project and move"))
        : chosen === undefined
          ? resolve(msg("Move thread"))
          : resolve(msg`Move to ${{ machine: chosen.label }}`),
    projectId: project.projectId ?? check.suggestedProject ?? check.option?.projectId ?? undefined,
  };
}

export type HandoffTarget = Pick<HandoffMachine, "environmentId" | "label">;

/** Past this many machines, the picker's list reads better than a menu. */
const MAX_NAMED_HANDOFF_TARGETS = 8;

/** The machines a thread menu names, or null to offer the picker: with none, too many, or two alike. */
export function namedHandoffTargets(
  targets: ReadonlyArray<HandoffTarget>,
): ReadonlyArray<HandoffTarget> | null {
  if (targets.length === 0 || targets.length > MAX_NAMED_HANDOFF_TARGETS) return null;
  return new Set(targets.map((target) => target.label)).size === targets.length ? targets : null;
}

const TARGET_ACTION = "continue-on:";
export type HandoffMenuId = "continue-elsewhere" | `${typeof TARGET_ACTION}${string}`;

/** A thread menu's entries for moving: the linked machines by name, or the picker. */
export const handoffMenuEntries = (
  targets: ReadonlyArray<HandoffTarget> | null | undefined,
  /** Other entries share its submenu. Alone, a machine's name needs a verb. */
  grouped: boolean,
  resolve: M = mSource,
): ReadonlyArray<{ readonly id: HandoffMenuId; readonly label: string }> =>
  targets
    ? targets.map(({ environmentId, label }) => ({
        id: `${TARGET_ACTION}${environmentId}` as const,
        label:
          grouped || targets.length > 1 ? label : resolve(msg`Continue on ${{ machine: label }}…`),
      }))
    : [{ id: "continue-elsewhere", label: resolve(msg("Continue on another machine…")) }];

/** Which machine a menu entry moves to: null for the picker, undefined for any other entry. */
export const handoffMenuTarget = (id: string): EnvironmentId | null | undefined =>
  id === "continue-elsewhere"
    ? null
    : id.startsWith(TARGET_ACTION)
      ? (id.slice(TARGET_ACTION.length) as EnvironmentId)
      : undefined;

/**
 * Watches a thread while its machines link or its project is cloned: the server learns of the move
 * only after that, so it cannot tell that a message came later. Called before the move starts, it
 * says why the thread stays, or null.
 */
export function watchForMessages(
  thread: () => Pick<EnvironmentThreadShell, "source"> | null,
): (resolve?: M) => string | null {
  const lastWritten = () => {
    const at = thread()?.source.latestUserAuthoredMessageAt;
    return at ? DateTime.toEpochMillis(at) : null;
  };
  const written = lastWritten();
  return (resolve = mSource) =>
    lastWritten() === written
      ? null
      : resolve(msg("A message sent in the meantime keeps this thread here."));
}

/** Links the thread's machine to `machine` ahead of its move. Null once linked, else why not. */
export async function linkForHandoff(
  input: Pick<Parameters<typeof linkWithMintedCode>[0], "machine" | "access" | "mint"> & {
    readonly link: (create: PeerLinkCreateInput) => Promise<AtomCommandResult<unknown, unknown>>;
  },
  resolve: M = mSource,
): Promise<string | null> {
  const outcome = await linkWithMintedCode({
    ...input,
    link: async (create) => {
      // A link another client made meanwhile keeps its access and the work running over it.
      const result = await input.link({ ...create, unlessLinked: true });
      return result._tag === "Success"
        ? Result.succeed(result.value)
        : Result.fail(squashAtomCommandFailure(result));
    },
  });
  return outcome.kind === "linked"
    ? null
    : (outcome.detail ?? linkBatchFailureLabel(outcome.failure, resolve));
}
