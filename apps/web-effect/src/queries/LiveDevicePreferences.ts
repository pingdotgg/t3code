import * as Effect from "effect/Effect";
import * as Query from "effect/ui/Query";

import { CoreDevicePreferences } from "../domain/settings/CoreSettingsDomain.ts";
import { SettingsCoreApi } from "../services/SettingsCoreApi.ts";

/** This device's preferences (microphone, notifications and the like); the latest, then each change. */
export class LiveDevicePreferences extends Query.StreamService<LiveDevicePreferences>()(
  "settings/LiveDevicePreferences",
  { success: CoreDevicePreferences },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const settings = yield* SettingsCoreApi;
      return () => settings.devicePreferences;
    }),
  );
}
