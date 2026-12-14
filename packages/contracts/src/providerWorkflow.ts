import * as Schema from "effect/Schema";
import { EnvironmentId, NodeId, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { DelegatedTaskRole } from "./delegatedTaskRole.ts";
import { ProviderOptionSelection } from "./model.ts";
import type { ModelSelection } from "./modelSelection.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";

const Name = TrimmedNonEmptyString.check(Schema.isMaxLength(128));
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
      target.anyCompatible === true ||
      target.driverKind !== undefined ||
      target.providerInstanceId !== undefined ||
      target.model !== undefined ||
      target.environmentId !== undefined ||
      (target.options?.length ?? 0) > 0 ||
      (target.differentDriverFrom?.length ?? 0) > 0 ||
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

export const LinkedWorkflowSeat = Schema.Struct({
  participant: Participant,
  assignments: Schema.Array(Schema.Tuple([Name, ProviderDriverKind])).check(
    Schema.isMaxLength(1024),
  ),
  excludedDrivers: Schema.Array(ProviderDriverKind).check(Schema.isMaxLength(64)),
});
export type LinkedWorkflowSeat = typeof LinkedWorkflowSeat.Type;

export function linkedWorkflowSeat(
  rounds: ProviderWorkflowRounds,
  participantId: string,
  assignments: ReadonlyMap<string, ProviderDriverKind>,
  environmentId: EnvironmentId,
): LinkedWorkflowSeat | undefined {
  const round = rounds.find((r) => r.participants.some((p) => p.id === participantId));
  const participant = round?.participants.find((p) => p.id === participantId);
  if (!round || !participant || assignments.has(participantId)) return undefined;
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
  return {
    participant: { ...participant, ...(first ? { targets: [first, ...later] } : {}) },
    assignments: [...assignments].filter(([id]) => depends.has(id)),
    excludedDrivers: used.size + pending - 1 < (round.minimumDistinctDrivers ?? 0) ? [...used] : [],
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
