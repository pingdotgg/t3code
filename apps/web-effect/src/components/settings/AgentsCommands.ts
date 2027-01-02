import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";
import { AgentsAccessTag } from "../../domain/settings/AgentsModel.ts";

// App's T3 Connect device notice approves or revokes a device through this Command; the Sharing &
// access page keeps its own. It belongs in App.ts, which C-shell owns; this module keeps the import
// path App uses until then.

export const AccessAction = Schema.Literals([
  "revokePairingLink",
  "revokeClientSession",
  "revokeOtherClientSessions",
  "revokeConnectDevice",
  "approveConnectDevice",
]);

/** Settles a connect device from App's notice; the notice closes once the access list drops it. */
export class RunAccessAction extends Command.Service<RunAccessAction>()(
  "settings-agents/RunAccessAction",
  {
    args: { action: AccessAction, id: Schema.String },
    success: Component.Noop,
    invalidates: () => [AgentsAccessTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ action, id }) => {
        const run = (() => {
          switch (action) {
            case "revokePairingLink":
              return api.revokePairingLink(id);
            case "revokeClientSession":
              return api.revokeClientSession(id);
            case "revokeOtherClientSessions":
              return api.revokeOtherClientSessions;
            case "revokeConnectDevice":
              return api.revokeConnectDevice(id);
            case "approveConnectDevice":
              return api.approveConnectDevice(id);
          }
        })();
        // The notice reads the access list, so a failed settle leaves it showing.
        return run.pipe(Effect.ignore, Effect.as(Component.noop));
      };
    }),
  );
}
