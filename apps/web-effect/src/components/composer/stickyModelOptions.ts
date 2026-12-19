import * as Schema from "effect/Schema";

import { ModelOptionSelection } from "../../domain/composer/composerSchemas.ts";
import { storedJson } from "../../lib/storage.ts";

export const StickyModelOptionsMap = Schema.Record(
  Schema.String,
  Schema.Array(ModelOptionSelection),
);
export type StickyModelOptionsMap = typeof StickyModelOptionsMap.Type;

/**
 * apps/web composerDraftStore's stickyOptionsByModelByProvider: the traits last picked for each
 * model, by `modelKey`, which a later pick of that model starts with.
 */
export const StickyModelOptions = storedJson(
  "t3code.effect.composer.stickyOptions",
  StickyModelOptionsMap,
);

/** The map with `key`'s traits replaced; none left forgets the model. */
export const withStickyOptions = (
  map: StickyModelOptionsMap,
  key: string,
  options: ReadonlyArray<ModelOptionSelection>,
): StickyModelOptionsMap => {
  const { [key]: _replaced, ...rest } = map;
  return options.length === 0 ? rest : { ...rest, [key]: options };
};
