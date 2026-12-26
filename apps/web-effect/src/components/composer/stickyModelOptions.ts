import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ModelOptionSelection } from "../../domain/composer/composerSchemas.ts";
import { COMPOSER_DRAFTS_KEY, readStickyOptions, writeStickyOptions } from "./composerDraftFile.ts";

export const StickyModelOptionsMap = Schema.Record(
  Schema.String,
  Schema.Array(ModelOptionSelection),
);
export type StickyModelOptionsMap = typeof StickyModelOptionsMap.Type;

const SaveStickyModelOptions = Command.make(
  "t3/composer/SaveStickyModelOptions",
  { args: { map: StickyModelOptionsMap } },
  ({ map }) =>
    Effect.sync(() => {
      writeStickyOptions(map);
      return Component.noop;
    }),
);

/**
 * apps/web composerDraftStore's stickyOptionsByModelByProvider: the traits last picked for each
 * model, by `modelKey`, which a later pick of that model starts with.
 */
export const StickyModelOptions = {
  key: COMPOSER_DRAFTS_KEY,
  readOr: (fallback: StickyModelOptionsMap): StickyModelOptionsMap => {
    const saved = readStickyOptions();
    return Object.keys(saved).length === 0 ? fallback : saved;
  },
  write: (map: StickyModelOptionsMap) => void writeStickyOptions(map),
  save: (map: StickyModelOptionsMap) => SaveStickyModelOptions.make({ map }),
};

/** The map with `key`'s traits replaced; none left forgets the model. */
export const withStickyOptions = (
  map: StickyModelOptionsMap,
  key: string,
  options: ReadonlyArray<ModelOptionSelection>,
): StickyModelOptionsMap => {
  const { [key]: _replaced, ...rest } = map;
  return options.length === 0 ? rest : { ...rest, [key]: options };
};
