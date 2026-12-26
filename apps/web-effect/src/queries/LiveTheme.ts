import * as Effect from "effect/Effect";
import * as Query from "effect/ui/Query";

import { CoreThemeState } from "../domain/settings/CoreThemes.ts";
import { SettingsCoreApi } from "../services/SettingsCoreApi.ts";

/**
 * The chosen theme, the appearance mode and every theme on offer, environment themes included;
 * the latest, then each change. Resolve it against the OS appearance in the view.
 */
export class LiveTheme extends Query.StreamService<LiveTheme>()("settings/LiveTheme", {
  success: CoreThemeState,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const settings = yield* SettingsCoreApi;
      return () => settings.themeState;
    }),
  );
}
