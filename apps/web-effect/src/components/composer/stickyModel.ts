import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { ModelChoice } from "../../domain/composer/composerSchemas.ts";
import { COMPOSER_DRAFTS_KEY, readStickyModel, writeStickyModel } from "./composerDraftFile.ts";

const decodeChoice = Schema.decodeUnknownOption(ModelChoice);

export const SaveStickyModel = Command.make(
  "t3/composer/SaveStickyModel",
  { args: { choice: ModelChoice } },
  ({ choice }) =>
    Effect.sync(() => {
      writeStickyModel(choice);
      return Component.noop;
    }),
);

/**
 * apps/web composerDraftStore's sticky selection: the model last picked in any composer in this
 * browser. A new draft starts on it unless its project names a default model.
 */
export const StickyModel = {
  /** The storage key it is saved under, whose writes by other tabs a reader follows. */
  key: COMPOSER_DRAFTS_KEY,
  read: (): Option.Option<ModelChoice> =>
    Option.flatMap(Option.fromNullishOr(readStickyModel()), decodeChoice),
  write: (choice: ModelChoice) => void writeStickyModel(choice),
  save: (choice: ModelChoice) => SaveStickyModel.make({ choice }),
};
