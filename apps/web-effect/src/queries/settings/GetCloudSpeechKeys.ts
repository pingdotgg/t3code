import { EnvironmentId, CloudSpeechKeys } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Query } from "effect/ui";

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
