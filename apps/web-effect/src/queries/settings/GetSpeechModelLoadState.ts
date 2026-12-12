import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Query } from "effect/ui";

import { CoreSpeechModelLoadState } from "../../domain/settings/CoreSettingsDomain.ts";
import { SettingsCoreApi, SpeechReadError } from "../../services/SettingsCoreApi.ts";

/**
 * Whether the selected speech model is in the environment's memory, for Voice's Advanced
 * "Model memory" row. It changes on the environment, so the row reads it again each second.
 */
export class GetSpeechModelLoadState extends Query.Service<GetSpeechModelLoadState>()(
  "settingsCore/GetSpeechModelLoadState",
  {
    args: { environmentId: EnvironmentId },
    success: Schema.NullOr(CoreSpeechModelLoadState),
    error: SpeechReadError,
    staleTime: "0 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const settings = yield* SettingsCoreApi;
      return ({ environmentId }) => settings.speechModelLoadState(environmentId);
    }),
  );
}
