import { ClientSettingsSchema } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Query } from "effect/ui";

import { SettingsCoreApi } from "../services/SettingsCoreApi.ts";

/** This browser's client settings, the same in every environment; the latest, then each change. */
export class LiveClientSettings extends Query.StreamService<LiveClientSettings>()(
  "settings/LiveClientSettings",
  { success: ClientSettingsSchema },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const settings = yield* SettingsCoreApi;
      return () => settings.clientSettings;
    }),
  );
}
