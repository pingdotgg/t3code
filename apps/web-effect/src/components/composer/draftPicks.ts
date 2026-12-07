import { Command, Component } from "effect/ui";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { InteractionModeValue, ModelChoice } from "../../domain/composer/composerSchemas.ts";
import { storedJson } from "../../lib/storage.ts";

/**
 * apps/web composerDraftStore's model pick (`activeProvider` with `modelSelectionExplicit`) and
 * `interactionMode` for a thread composer, by draft key. A send clears the draft's text but keeps
 * these, as apps/web's composerDraftContent leaves them out of what it clears.
 */
export const DraftPick = Schema.Struct({
  model: Schema.optionalKey(ModelChoice),
  interactionMode: Schema.optionalKey(InteractionModeValue),
});
export type DraftPick = typeof DraftPick.Type;

export const DraftPicks = storedJson(
  "t3code.effect.composer.draftPicks",
  Schema.Record(Schema.String, DraftPick),
);

export const draftPickOf = (key: string): DraftPick => DraftPicks.readOr({})[key] ?? {};

/** Changes the fields given; a null model drops the pick, and an empty pick drops the entry. */
export const SaveDraftPick = Command.make(
  "SaveDraftPick",
  {
    args: {
      key: Schema.String,
      model: Schema.optionalKey(Schema.NullOr(ModelChoice)),
      interactionMode: Schema.optionalKey(InteractionModeValue),
    },
  },
  ({ key, model, interactionMode }) =>
    Effect.sync(() => {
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
      return Component.noop;
    }),
);
