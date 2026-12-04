import { EnvironmentId, CloudSpeechModel } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Query } from "effect/ui";

import { SettingsCoreApi, SpeechReadError } from "../../services/SettingsCoreApi.ts";

/** OpenRouter's transcription models, which the environment fetches from OpenRouter. */
export class GetCloudSpeechModels extends Query.Service<GetCloudSpeechModels>()(
  "settingsCore/GetCloudSpeechModels",
  {
    args: { environmentId: EnvironmentId },
    success: Schema.Array(CloudSpeechModel),
    error: SpeechReadError,
    staleTime: "5 minutes",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const settings = yield* SettingsCoreApi;
      return ({ environmentId }) => settings.cloudSpeechModels(environmentId);
    }),
  );
}
