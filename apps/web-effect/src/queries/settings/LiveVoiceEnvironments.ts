import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Query from "effect/ui/Query";

import { CoreVoiceEnvironment, SettingsCoreApi } from "../../services/SettingsCoreApi.ts";

/** Every environment "Transcribe with" offers, with its voice capabilities; then each change. */
export class LiveVoiceEnvironments extends Query.StreamService<LiveVoiceEnvironments>()(
  "settingsCore/LiveVoiceEnvironments",
  { success: Schema.Array(CoreVoiceEnvironment) },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const settings = yield* SettingsCoreApi;
      return () => settings.voiceEnvironments;
    }),
  );
}
