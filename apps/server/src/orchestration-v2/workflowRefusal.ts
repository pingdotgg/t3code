import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DelegatedTaskRole } from "@t3tools/contracts/delegatedTaskRole";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  type ProviderWorkflowParticipant,
  type ProviderWorkflowParticipation,
  type ProviderWorkflowRounds,
  type ProviderWorkflowTarget,
  type WorkflowTargetMismatch,
  workflowTargetMismatch,
} from "@t3tools/contracts/providerWorkflow";

/** Each refusal names one of these in its message, so a caller can tell them apart without parsing prose. */
export type WorkflowRefusalReason =
  | "declaration_missing"
  | "declaration_inactive"
  | "participant_unknown"
  | "role_mismatch"
  | "participant_taken"
  | "target_mismatch"
  | "diversity"
  | "no_route";

export interface WorkflowRefusal {
  readonly reason: WorkflowRefusalReason;
  readonly message: string;
}

export interface WorkflowRosterEntry {
  readonly participant: string;
  readonly taskId: string;
  readonly status: string;
  readonly driver: ProviderDriverKind;
}

export interface WorkflowChoice {
  readonly driver: ProviderDriverKind | undefined;
  readonly selection: ModelSelection | undefined;
  readonly environmentId?: EnvironmentId | undefined;
}

const LISTED = 16;
const RELEASED_STATUSES: ReadonlySet<string> = new Set(["cancelled", "failed", "interrupted"]);

/** The members that hold their participant: a failed, cancelled or interrupted one frees it. */
export function acceptedWorkflowRoster(
  members: ReadonlyArray<{
    readonly id: string;
    readonly status: string;
    readonly driver: ProviderDriverKind;
    readonly workflowParticipation?: { readonly participant: string } | undefined;
  }>,
): WorkflowRosterEntry[] {
  return members.flatMap((member) =>
    member.workflowParticipation && !RELEASED_STATUSES.has(member.status)
      ? [
          {
            participant: member.workflowParticipation.participant,
            taskId: member.id,
            status: member.status,
            driver: member.driver,
          },
        ]
      : [],
  );
}

export function bounded(items: readonly string[]) {
  const more = items.length > LISTED ? `, and ${items.length - LISTED} more` : "";
  return items.slice(0, LISTED).join(", ") + more;
}

function rosterText(roster: readonly WorkflowRosterEntry[]) {
  return roster.length === 0
    ? " Active roster: none."
    : ` Active roster: ${bounded(roster.map((e) => `${e.participant}=${e.taskId} (${e.status}, ${e.driver})`))}.`;
}

export function workflowRefusal(
  reason: WorkflowRefusalReason,
  detail: string,
  roster?: readonly WorkflowRosterEntry[],
): WorkflowRefusal {
  return {
    reason,
    message: `Workflow refusal [${reason}]: ${detail}${roster ? rosterText(roster) : ""}`,
  };
}

function targetText(target: ProviderWorkflowTarget, drivers: ReadonlyMap<string, string>) {
  const fields = [
    target.driverKind && `driverKind ${target.driverKind}`,
    target.environmentId && `environmentId ${target.environmentId}`,
    target.providerInstanceId && `providerInstanceId ${target.providerInstanceId}`,
    target.model && `model ${target.model}`,
    target.options?.length &&
      `options ${target.options.map((o) => `${o.id}=${String(o.value)}`).join(" ")}`,
    target.differentDriverFrom?.length &&
      `differentDriverFrom ${target.differentDriverFrom
        .map((id) => `${id} (${drivers.get(id) ?? "not accepted yet"})`)
        .join(", ")}`,
  ].filter((field): field is string => typeof field === "string");
  return fields.length > 0 ? fields.join("; ") : "any compatible route";
}

export function workflowDeclarationMissing(declaredBy: string | undefined) {
  return workflowRefusal(
    "declaration_missing",
    `Workflow declaration "${declaredBy}" does not exist in this parent thread. Create the declaring task with rounds first and pass its returned taskId as declaredBy.`,
  );
}

/** The participant's targets, in preference order, with the driver each referenced participant took. */
export function workflowTargetsText(
  participant: ProviderWorkflowParticipant,
  drivers: ReadonlyMap<string, ProviderDriverKind>,
) {
  return bounded(
    (participant.targets ?? [{ anyCompatible: true as const }]).map(
      (target, index) => `#${index + 1} ${targetText(target, drivers)}`,
    ),
  );
}

function chosenText(field: WorkflowTargetMismatch, choice: WorkflowChoice) {
  switch (field) {
    case "driverKind":
    case "differentDriverFrom":
      return choice.driver ?? "an unknown driver";
    case "environmentId":
      return choice.environmentId ?? "this environment";
    case "providerInstanceId":
      return choice.selection?.instanceId ?? "no instance";
    case "model":
      return choice.selection?.model ?? "no model";
    case "options":
      return (
        choice.selection?.options?.map((o) => `${o.id}=${String(o.value)}`).join(" ") ||
        "no options"
      );
  }
}

/** Why each of the participant's targets refuses this route, or undefined when one accepts it. */
export function workflowChoiceMisses(
  participant: ProviderWorkflowParticipant,
  choice: WorkflowChoice & { readonly selection: ModelSelection },
  drivers: ReadonlyMap<string, ProviderDriverKind>,
) {
  const why: string[] = [];
  for (const [index, target] of (participant.targets ?? [{}]).entries()) {
    const miss = workflowTargetMismatch(
      target,
      choice.driver,
      choice.selection,
      drivers,
      choice.environmentId,
    );
    if (miss === undefined) return undefined;
    why.push(
      `#${index + 1} ${targetText(target, drivers)} fails ${miss} (chose ${chosenText(miss, choice)})`,
    );
  }
  return bounded(why);
}

/**
 * Whether a delegated task may take its workflow participant. Without a choice it checks only what
 * holds for every route, so a caller can refuse before it picks or contacts one.
 */
export function workflowParticipantRefusal(input: {
  readonly membership: ProviderWorkflowParticipation;
  readonly rounds: ProviderWorkflowRounds | undefined;
  readonly roster: readonly WorkflowRosterEntry[];
  /** Undefined skips the role check, for a caller that has not resolved the role yet. */
  readonly role: DelegatedTaskRole | undefined;
  readonly choice?: WorkflowChoice;
}): WorkflowRefusal | undefined {
  const { membership, rounds, roster, choice } = input;
  if (!rounds) return workflowDeclarationMissing(membership.declaredBy);
  const round = rounds.find((r) => r.participants.some((p) => p.id === membership.participant));
  const slot = round?.participants.find((p) => p.id === membership.participant);
  if (!round || !slot)
    return workflowRefusal(
      "participant_unknown",
      `Workflow participant "${membership.participant}" does not exist in the declared rounds. Declared participants: ${bounded(rounds.flatMap((r) => r.participants.map((p) => p.id)))}.`,
      roster,
    );
  if (slot.role !== undefined && input.role !== undefined && slot.role !== input.role)
    return workflowRefusal(
      "role_mismatch",
      `The delegated role "${input.role}" does not match the workflow participant "${slot.id}", which takes role "${slot.role}".`,
      roster,
    );
  const taken = roster.find((entry) => entry.participant === slot.id);
  if (taken)
    return workflowRefusal(
      "participant_taken",
      `Workflow participant "${slot.id}" has already been accepted as task ${taken.taskId} (${taken.status}). It frees up only if that task fails, is cancelled, or is interrupted.`,
      roster,
    );
  if (!choice) return undefined;
  const outside = `The selected provider, model, or options are outside the participant's permitted choices. Workflow participant "${slot.id}"`;
  const { selection } = choice;
  const drivers = new Map(roster.map((e) => [e.participant, e.driver]));
  if (!selection)
    return workflowRefusal(
      "target_mismatch",
      `${outside} needs a model selection matching one of its targets: ${workflowTargetsText(slot, drivers)}.`,
      roster,
    );
  const misses = workflowChoiceMisses(slot, { ...choice, selection }, drivers);
  if (misses !== undefined)
    return workflowRefusal("target_mismatch", `${outside} targets: ${misses}.`, roster);
  if (round.minimumDistinctDrivers !== undefined && choice.driver !== undefined) {
    drivers.set(slot.id, choice.driver);
    const assigned = round.participants.flatMap((p) =>
      drivers.has(p.id) ? [drivers.get(p.id)!] : [],
    );
    const distinct = [...new Set(assigned)];
    const open = round.participants.length - assigned.length;
    if (distinct.length + open < round.minimumDistinctDrivers)
      return workflowRefusal(
        "diversity",
        `This choice prevents the workflow round from reaching its required provider diversity. Round "${round.id}" needs ${round.minimumDistinctDrivers} distinct drivers; with this choice its participants use ${bounded(distinct)} and ${open} remain open.`,
        roster,
      );
  }
  return undefined;
}
