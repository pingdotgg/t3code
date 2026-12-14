import * as Schema from "effect/Schema";
import { EnvironmentId, NodeId, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { DelegatedTaskRole } from "./delegatedTaskRole.ts";
import { ProviderOptionSelection } from "./model.ts";
import type { ModelSelection } from "./modelSelection.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";

const Name = TrimmedNonEmptyString.check(Schema.isMaxLength(128));

interface WorkflowTargetFields {
  readonly anyCompatible?: true | undefined;
  readonly driverKind?: unknown;
  readonly providerInstanceId?: unknown;
  readonly environmentId?: unknown;
  readonly model?: unknown;
  readonly options?: ReadonlyArray<unknown> | undefined;
  readonly differentDriverFrom?: ReadonlyArray<string> | undefined;
}

function isExplicitWorkflowTarget(target: WorkflowTargetFields) {
  return (
    target.anyCompatible === true ||
    target.driverKind !== undefined ||
    target.providerInstanceId !== undefined ||
    target.model !== undefined ||
    target.environmentId !== undefined ||
    (target.options?.length ?? 0) > 0 ||
    (target.differentDriverFrom?.length ?? 0) > 0
  );
}

/** The target, marked anyCompatible once removing a constraint left it unrestricted. */
export function explicitWorkflowTarget<T extends WorkflowTargetFields>(target: T) {
  return isExplicitWorkflowTarget(target) ? target : { ...target, anyCompatible: true as const };
}

const Target = Schema.Struct({
  anyCompatible: Schema.optional(Schema.Literal(true)),
  driverKind: Schema.optional(ProviderDriverKind),
  providerInstanceId: Schema.optional(ProviderInstanceId),
  environmentId: Schema.optional(EnvironmentId).annotate({
    description: "The instance ID's environment. Omit for a local instance.",
  }),
  model: Schema.optional(TrimmedNonEmptyString),
  options: Schema.optional(Schema.Array(ProviderOptionSelection).check(Schema.isMaxLength(32))),
  differentDriverFrom: Schema.optional(Schema.Array(Name).check(Schema.isMaxLength(32))).annotate({
    description: "Earlier participant IDs whose provider must differ from this target's.",
  }),
}).check(
  Schema.makeFilter(
    (target) =>
      isExplicitWorkflowTarget(target) ||
      "An unrestricted fallback must explicitly use anyCompatible: true.",
  ),
);
const Participant = Schema.Struct({
  id: Name,
  role: Schema.optional(DelegatedTaskRole),
  maySkip: Schema.optional(Schema.Boolean),
  targets: Schema.optional(Schema.NonEmptyArray(Target).check(Schema.isMaxLength(32))).annotate({
    description: "Preference order. Omit to accept any compatible route.",
  }),
});
export type ProviderWorkflowParticipant = typeof Participant.Type;

const Round = Schema.Struct({
  id: Name,
  participants: Schema.NonEmptyArray(Participant).check(Schema.isMaxLength(64)),
  minimumDistinctDrivers: Schema.optional(PositiveInt),
});
export const ProviderWorkflowRounds = Schema.NonEmptyArray(Round).check(
  Schema.isMaxLength(32),
  Schema.makeFilter((rounds) => {
    const ids = new Set<string>();
    const roundIds = new Set<string>();
    for (const round of rounds) {
      if (roundIds.has(round.id)) return "Workflow round IDs must be unique.";
      roundIds.add(round.id);
      if ((round.minimumDistinctDrivers ?? 0) > round.participants.length)
        return "Provider diversity exceeds the number of participants in a round.";
      for (const participant of round.participants) {
        if (ids.has(participant.id))
          return "Workflow participant IDs must be unique across rounds.";
        for (const target of participant.targets ?? []) {
          if (target.differentDriverFrom?.some((id) => !ids.has(id)))
            return "An independent participant must refer to an earlier participant.";
          const options = target.options ?? [];
          if (new Set(options.map((option) => option.id)).size !== options.length)
            return "A participant target may specify each model option once.";
        }
        ids.add(participant.id);
      }
    }
    return true;
  }),
);
export type ProviderWorkflowRounds = typeof ProviderWorkflowRounds.Type;

export const ProviderWorkflowParticipation = Schema.Struct({
  participant: Name,
  rounds: Schema.optional(ProviderWorkflowRounds),
  declaredBy: Schema.optional(NodeId),
}).check(
  Schema.makeFilter((value) => {
    if ((value.rounds === undefined) === (value.declaredBy === undefined))
      return "Declare rounds or refer to the original declaration task ID.";
    return (
      !value.rounds ||
      workflowParticipant(value.rounds, value.participant) !== undefined ||
      "The current participant must be in the declared rounds."
    );
  }),
);
export type ProviderWorkflowParticipation = typeof ProviderWorkflowParticipation.Type;

export function workflowParticipant(rounds: ProviderWorkflowRounds, id: string) {
  for (const round of rounds) {
    const participant = round.participants.find((member) => member.id === id);
    if (participant) return participant;
  }
  return undefined;
}

const LEGACY_THINKING_LEVEL_OPTION_ID = "thinking_level";
const THOUGHT_LEVEL_OPTION_ID = "thought_level";

export function workflowTargetOptionsMatch(
  requiredOptions: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }>,
  chosenOptions:
    | ReadonlyArray<{ readonly id: string; readonly value: string | boolean }>
    | undefined,
): boolean {
  if (requiredOptions.length === 0) return true;
  if (!chosenOptions || chosenOptions.length === 0) return false;
  const requiredIds = new Set(requiredOptions.map((option) => option.id));
  const chosenIds = new Set(chosenOptions.map((option) => option.id));
  const canAliasThinking =
    !(
      requiredIds.has(LEGACY_THINKING_LEVEL_OPTION_ID) && requiredIds.has(THOUGHT_LEVEL_OPTION_ID)
    ) &&
    !(chosenIds.has(LEGACY_THINKING_LEVEL_OPTION_ID) && chosenIds.has(THOUGHT_LEVEL_OPTION_ID));
  return requiredOptions.every((required) => {
    const matchId =
      canAliasThinking && !chosenIds.has(required.id)
        ? required.id === LEGACY_THINKING_LEVEL_OPTION_ID
          ? THOUGHT_LEVEL_OPTION_ID
          : required.id === THOUGHT_LEVEL_OPTION_ID
            ? LEGACY_THINKING_LEVEL_OPTION_ID
            : required.id
        : required.id;
    return chosenOptions.some((chosen) => chosen.id === matchId && chosen.value === required.value);
  });
}

export type ProviderWorkflowTarget = NonNullable<ProviderWorkflowParticipant["targets"]>[number];

/** The first field of a participant target that a route fails, named as the target names it. */
export type WorkflowTargetMismatch =
  | "driverKind"
  | "environmentId"
  | "providerInstanceId"
  | "model"
  | "options"
  | "differentDriverFrom";

export function workflowTargetMismatch(
  target: ProviderWorkflowTarget,
  driver: ProviderDriverKind | undefined,
  selection: ModelSelection,
  acceptedDrivers: ReadonlyMap<string, ProviderDriverKind>,
  remoteEnvironmentId?: EnvironmentId,
): WorkflowTargetMismatch | undefined {
  if (target.driverKind !== undefined && target.driverKind !== driver) return "driverKind";
  // A target that names an instance without an environment names a local one.
  if (
    (target.environmentId !== undefined || target.providerInstanceId !== undefined) &&
    target.environmentId !== remoteEnvironmentId
  )
    return "environmentId";
  if (target.providerInstanceId !== undefined && target.providerInstanceId !== selection.instanceId)
    return "providerInstanceId";
  if (target.model !== undefined && target.model !== selection.model) return "model";
  if (!workflowTargetOptionsMatch(target.options ?? [], selection.options)) return "options";
  if (
    !(target.differentDriverFrom ?? []).every(
      (id) => driver !== undefined && acceptedDrivers.has(id) && acceptedDrivers.get(id) !== driver,
    )
  )
    return "differentDriverFrom";
  return undefined;
}

export function workflowTargetRank(
  participant: ProviderWorkflowParticipant,
  driver: ProviderDriverKind | undefined,
  selection: ModelSelection,
  acceptedDrivers: ReadonlyMap<string, ProviderDriverKind>,
  remoteEnvironmentId?: EnvironmentId,
): number | null {
  const rank = (participant.targets ?? [{}]).findIndex(
    (target) =>
      workflowTargetMismatch(target, driver, selection, acceptedDrivers, remoteEnvironmentId) ===
      undefined,
  );
  return rank >= 0 ? rank : null;
}

/**
 * The participants whose absence does not hold up a `differentDriverFrom` reference to them: one
 * the workflow lets skip, and one whose task failed, was cancelled, or was interrupted.
 */
export function waivableWorkflowParticipants(
  rounds: ProviderWorkflowRounds,
  ended: Iterable<string> = [],
): ReadonlySet<string> {
  const waivable = new Set(ended);
  for (const round of rounds)
    for (const participant of round.participants)
      if (participant.maySkip === true) waivable.add(participant.id);
  return waivable;
}

/**
 * The participant's targets with each reference to a waivable participant that holds no seat
 * removed, so a skipped or ended peer cannot hold it up. A target left unrestricted accepts any
 * compatible route, as an explicit one would.
 */
export function bindWorkflowParticipant(
  participant: ProviderWorkflowParticipant,
  acceptedDrivers: ReadonlyMap<string, ProviderDriverKind>,
  waivable: ReadonlySet<string>,
): ProviderWorkflowParticipant {
  const waived = (id: string) => waivable.has(id) && !acceptedDrivers.has(id);
  if (!participant.targets?.some((target) => target.differentDriverFrom?.some(waived)))
    return participant;
  const bind = (target: ProviderWorkflowTarget): ProviderWorkflowTarget => {
    if (!target.differentDriverFrom?.some(waived)) return target;
    const { differentDriverFrom, ...rest } = target;
    const kept = (differentDriverFrom ?? []).filter((id) => !waived(id));
    return explicitWorkflowTarget(kept.length > 0 ? { ...rest, differentDriverFrom: kept } : rest);
  };
  const [head, ...tail] = participant.targets;
  return { ...participant, targets: [bind(head), ...tail.map(bind)] };
}

/** The route an accepted participant took; the selection is unknown for older records. */
export interface AcceptedWorkflowRoute {
  readonly driver: ProviderDriverKind;
  readonly selection?: ModelSelection | undefined;
  readonly environmentId?: EnvironmentId | undefined;
}

export interface WorkflowDependent {
  readonly participant: string;
  readonly driver: ProviderDriverKind;
  /** The accepted route is unknown, so any of its targets may name the participant. */
  readonly unknown: boolean;
}

/**
 * The accepted participants whose route needs a driver other than `participantId`'s: each one that
 * took a target naming it while the reference was waived. Without a known route, any target may.
 */
export function workflowDependents(
  rounds: ProviderWorkflowRounds,
  participantId: string,
  accepted: ReadonlyMap<string, AcceptedWorkflowRoute>,
  waivable: ReadonlySet<string>,
): WorkflowDependent[] {
  const drivers = new Map([...accepted].map(([id, route]) => [id, route.driver]));
  return rounds.flatMap((round) =>
    round.participants.flatMap((participant) => {
      const route = accepted.get(participant.id);
      const names = (target: ProviderWorkflowTarget | undefined) =>
        target?.differentDriverFrom?.includes(participantId) === true;
      if (!route || participant.id === participantId || !participant.targets?.some(names))
        return [];
      const rank = route.selection
        ? workflowTargetRank(
            bindWorkflowParticipant(participant, drivers, waivable),
            route.driver,
            route.selection,
            drivers,
            route.environmentId,
          )
        : null;
      if (rank !== null && !names(participant.targets[rank])) return [];
      return [{ participant: participant.id, driver: route.driver, unknown: rank === null }];
    }),
  );
}

export const LinkedWorkflowSeat = Schema.Struct({
  participant: Participant,
  assignments: Schema.Array(Schema.Tuple([Name, ProviderDriverKind])).check(
    Schema.isMaxLength(1024),
  ),
  excludedDrivers: Schema.Array(ProviderDriverKind).check(Schema.isMaxLength(64)),
});
export type LinkedWorkflowSeat = typeof LinkedWorkflowSeat.Type;

/**
 * The seat a linked destination routes, and the accepted participants it must stay independent of.
 * Their drivers are among the seat's excluded drivers, so a destination of any version avoids them.
 */
export function linkedWorkflowSeat(
  rounds: ProviderWorkflowRounds,
  participantId: string,
  accepted: ReadonlyMap<string, AcceptedWorkflowRoute>,
  environmentId: EnvironmentId,
  ended: Iterable<string> = [],
): { readonly seat: LinkedWorkflowSeat; readonly dependents: WorkflowDependent[] } | undefined {
  const round = rounds.find((r) => r.participants.some((p) => p.id === participantId));
  const declared = round?.participants.find((p) => p.id === participantId);
  if (!round || !declared || accepted.has(participantId)) return undefined;
  const assignments = new Map([...accepted].map(([id, route]) => [id, route.driver]));
  const waivable = waivableWorkflowParticipants(rounds, ended);
  const participant = bindWorkflowParticipant(declared, assignments, waivable);
  const choices = participant.targets?.flatMap((target) => {
    if (
      target.environmentId !== undefined
        ? target.environmentId !== environmentId
        : target.providerInstanceId !== undefined
    )
      return [];
    const { environmentId: _origin, ...local } = target;
    return [{ ...local, anyCompatible: true as const }];
  });
  if (choices && !choices.length) return undefined;
  const pending = round.participants.filter((p) => !assignments.has(p.id)).length;
  const used = new Set(
    round.participants.flatMap((p) => {
      const d = assignments.get(p.id);
      return d ? [d] : [];
    }),
  );
  const depends = new Set(choices?.flatMap((c) => c.differentDriverFrom ?? []));
  const [first, ...later] = choices ?? [];
  const diversity = used.size + pending - 1 < (round.minimumDistinctDrivers ?? 0) ? [...used] : [];
  const dependents = workflowDependents(rounds, participantId, accepted, waivable);
  return {
    seat: {
      participant: { ...participant, ...(first ? { targets: [first, ...later] } : {}) },
      assignments: [...assignments].filter(([id]) => depends.has(id)),
      excludedDrivers: [...new Set([...diversity, ...dependents.map((d) => d.driver)])],
    },
    dependents,
  };
}

export function scheduledWorkflowParticipants(drivers: readonly ProviderDriverKind[]) {
  return [...new Set(drivers)].map(
    (driverKind) =>
      ({
        id: driverKind,
        targets: [{ driverKind }] as const,
      }) satisfies ProviderWorkflowParticipant,
  );
}
