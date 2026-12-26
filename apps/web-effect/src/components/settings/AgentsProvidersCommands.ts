import * as Command from "effect/ui/Command";
import { ClientServerSettingsPatch } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";
import { AgentsEnvironmentTag } from "../../domain/settings/AgentsModel.ts";

// The T3 Connect onboarding dialog saves its device-approval choice through this Command; the
// settings pages keep their own. It belongs in cloud/ConnectOnboardingDialog.ts, which C-features
// owns; this module keeps the import path that dialog uses until then.

/** Saves a server settings patch; the error text, or null once saved. */
export class SaveServerSettings extends Command.Service<SaveServerSettings>()(
  "settings-agents/SaveServerSettings",
  {
    args: { patch: ClientServerSettingsPatch },
    success: Schema.NullOr(Schema.String),
    mode: "queue",
    invalidates: () => [AgentsEnvironmentTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ patch }) =>
        api.saveServerSettings(patch).pipe(
          Effect.as(null),
          Effect.catch((error) => Effect.succeed(SettingsAgentsApi.settingsAgentsErrorText(error))),
        );
    }),
  );
}
