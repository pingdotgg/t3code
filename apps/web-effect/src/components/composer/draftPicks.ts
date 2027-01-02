import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  InteractionModeValue,
  ModelChoice,
  ModelOptionSelection,
  RuntimeModeValue,
} from "../../domain/composer/composerSchemas.ts";
import {
  draftEntryOf,
  entryWithMode,
  entryWithModelPick,
  interactionModeOfEntry,
  modelPickOfEntry,
  readDraftsState,
  updateDraftEntry,
} from "./composerDraftFile.ts";

/**
 * apps/web composerDraftStore's model pick (`activeProvider` with `modelSelectionExplicit`) and
 * `interactionMode` for a thread composer, in its saved draft. A send clears the draft's text but
 * keeps these, as apps/web's composerDraftContent leaves them out of what it clears.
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

const decodeModelChoice = Schema.decodeUnknownOption(ModelChoice);

export const draftPickOf = (key: string): DraftPick => {
  const entry = draftEntryOf(readDraftsState(), key);
  const saved = modelPickOfEntry(entry);
  const choice = saved === null ? null : decodeModelChoice(saved);
  const interactionMode = interactionModeOfEntry(entry);
  return {
    ...(saved === null || choice === null || choice._tag === "None"
      ? {}
      : {
          model: {
            ...choice.value,
            ...(saved.options === undefined ? {} : { options: saved.options }),
            ...(saved.seeded ? { seeded: true } : {}),
          },
        }),
    ...(interactionMode === null ? {} : { interactionMode }),
  };
};

/** Changes the fields given; a null model drops the pick. */
export const writeDraftPick = (
  key: string,
  {
    model,
    interactionMode,
  }: { readonly model?: DraftModelPick | null; readonly interactionMode?: InteractionModeValue },
) =>
  updateDraftEntry(key, (entry) => {
    const withModel =
      model === undefined
        ? entry
        : entryWithModelPick(
            entry,
            model === null
              ? null
              : {
                  provider: model.provider,
                  model: model.model,
                  ...(model.options === undefined ? {} : { options: model.options }),
                  seeded: model.seeded === true,
                },
          );
    return interactionMode === undefined
      ? withModel
      : entryWithMode(withModel, "interactionMode", interactionMode);
  });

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
      updateDraftEntry(key, (entry) => {
        const held = modelPickOfEntry(entry);
        return held === null || held.provider !== choice.provider || held.model !== choice.model
          ? entry
          : entryWithModelPick(entry, { ...held, options });
      });
      return Component.noop;
    }),
);

/**
 * apps/web's finalizePromotedDraftThread moves a sent draft's composer draft to the thread it
 * started, so the thread keeps the draft's model (with its traits), permissions and mode, and the
 * draft's own entry (`from`) goes.
 */
export const CarryDraftPicks = Command.make(
  "CarryDraftPicks",
  {
    args: {
      key: Schema.String,
      from: Schema.optionalKey(Schema.String),
      model: DraftModelPick,
      runtimeMode: RuntimeModeValue,
      interactionMode: InteractionModeValue,
    },
  },
  ({ key, from, model, runtimeMode, interactionMode }) =>
    Effect.sync(() => {
      writeDraftPick(key, { model, interactionMode });
      updateDraftEntry(key, (entry) => entryWithMode(entry, "runtimeMode", runtimeMode));
      if (from !== undefined) updateDraftEntry(from, () => ({}));
      return Component.noop;
    }),
);
