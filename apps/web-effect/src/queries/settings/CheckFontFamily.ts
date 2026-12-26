import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Query from "effect/ui/Query";

import { SettingsCoreApi } from "../../services/SettingsCoreApi.ts";

/**
 * Why this device refuses a font family (not installed, or not monospace when asked), or null when
 * it can use it. Cached per family, so an answer about an earlier draft never shows for this one.
 */
export class CheckFontFamily extends Query.Service<CheckFontFamily>()(
  "settingsCore/CheckFontFamily",
  {
    args: { family: Schema.String, monospace: Schema.Boolean },
    success: Schema.NullOr(Schema.String),
    staleTime: "30 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const settings = yield* SettingsCoreApi;
      return (input) => settings.checkFontFamily(input);
    }),
  );
}
