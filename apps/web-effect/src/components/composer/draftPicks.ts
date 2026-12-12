import { Command, Component } from "effect/ui";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  InteractionModeValue,
  ModelChoice,
  ModelOptionSelection,
} from "../../domain/composer/composerSchemas.ts";
import { storedJson } from "../../lib/storage.ts";

/**
 * apps/web composerDraftStore's model pick (`activeProvider` with `modelSelectionExplicit`) and
 * `interactionMode` for a thread composer, by draft key. A send clears the draft's text but keeps
 * these, as apps/web's composerDraftContent leaves them out of what it clears.
 */
/** The picked model with the traits picked for it, as apps/web's draft `modelSelectionByProvider`. */
export const DraftModelPick = Schema.Struct({
  ...ModelChoice.fields,
  options: Schema.optionalKey(Schema.Array(ModelOptionSelection)),
  /**
   * A pick apps/web seeded (sticky model, project default, prompt link) rather than the user
   * made: it applies only to a thread that has not started (apps/web's draftModelSelectionApplies).
   */
  seeded: Schema.optionalKey(Schema.Boolean),
});
export type DraftModelPick = typeof DraftModelPick.Type;

export const DraftPick = Schema.Struct({
  model: Schema.optionalKey(DraftModelPick),
  interactionMode: Schema.optionalKey(InteractionModeValue),
});
export type DraftPick = typeof DraftPick.Type;

export const DraftPicks = storedJson(
  "t3code.effect.composer.draftPicks",
  Schema.Record(Schema.String, DraftPick),
);

export const draftPickOf = (key: string): DraftPick => DraftPicks.readOr({})[key] ?? {};

/** Changes the fields given; a null model drops the pick, and an empty pick drops the entry. */
export const writeDraftPick = (
  key: string,
  {
    model,
    interactionMode,
  }: { readonly model?: DraftModelPick | null; readonly interactionMode?: InteractionModeValue },
) => {
  const all = DraftPicks.readOr({});
  const { model: keptModel, ...rest } = all[key] ?? {};
  const next: DraftPick = {
    ...rest,
    ...(model === undefined
      ? keptModel === undefined
        ? {}
        : { model: keptModel }
      : model === null
        ? {}
        : { model }),
    ...(interactionMode === undefined ? {} : { interactionMode }),
  };
  const { [key]: _, ...others } = all;
  DraftPicks.write(Object.keys(next).length === 0 ? others : { ...others, [key]: next });
};

export const SaveDraftPick = Command.make(
  "SaveDraftPick",
  {
    args: {
      key: Schema.String,
      model: Schema.optionalKey(Schema.NullOr(DraftModelPick)),
      interactionMode: Schema.optionalKey(InteractionModeValue),
    },
  },
  (fields) =>
    Effect.sync(() => {
      writeDraftPick(fields.key, fields);
      return Component.noop;
    }),
);

/** The composer's traits for the model the draft holds; a pick of another model is left alone. */
export const SaveDraftPickOptions = Command.make(
  "SaveDraftPickOptions",
  {
    args: { key: Schema.String, choice: ModelChoice, options: Schema.Array(ModelOptionSelection) },
  },
  ({ key, choice, options }) =>
    Effect.sync(() => {
      const all = DraftPicks.readOr({});
      const pick = all[key];
      const held = pick?.model;
      if (pick !== undefined && held?.provider === choice.provider && held.model === choice.model) {
        DraftPicks.write({ ...all, [key]: { ...pick, model: { ...held, options } } });
      }
      return Component.noop;
    }),
);
