import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { CloudSpeechKeys } from "@t3tools/contracts/speech";
import * as Effect from "effect/Effect";
import * as Query from "effect/ui/Query";

import { SettingsCoreApi, SpeechReadError } from "../../services/SettingsCoreApi.ts";

/** Which cloud speech providers have an API key saved; invalidate it after saving or removing one. */
export class GetCloudSpeechKeys extends Query.Service<GetCloudSpeechKeys>()(
  "settingsCore/GetCloudSpeechKeys",
  {
    args: { environmentId: EnvironmentId },
    success: CloudSpeechKeys,
    error: SpeechReadError,
    staleTime: "0 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const settings = yield* SettingsCoreApi;
      return ({ environmentId }) => settings.cloudSpeechKeys(environmentId);
    }),
  );
}
