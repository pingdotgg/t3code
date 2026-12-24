import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Query from "effect/ui/Query";

import { CoreSpeechCatalog } from "../../domain/settings/CoreSettingsDomain.ts";
import { SettingsCoreApi, SpeechReadError } from "../../services/SettingsCoreApi.ts";

/**
 * The speech models on offer and which are installed, for Voice settings. Read again on each
 * visit; invalidate it after a speech action.
 */
export class GetSpeechCatalog extends Query.Service<GetSpeechCatalog>()(
  "settingsCore/GetSpeechCatalog",
  {
    args: { environmentId: EnvironmentId },
    success: CoreSpeechCatalog,
    error: SpeechReadError,
    staleTime: "0 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const settings = yield* SettingsCoreApi;
      return ({ environmentId }) => settings.speechCatalog(environmentId);
    }),
  );
}
