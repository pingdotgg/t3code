import { Command } from "effect/ui";
import {
  AuthMcpClientAccess,
  ProviderInstanceMutation,
  EnvironmentId,
  ProviderInstanceId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";
import {
  AgentsAccessTag,
  AgentsAuthState,
  AgentsCreatedPairing,
  AgentsDevicesTag,
  AgentsEnvironmentTag,
  AgentsMcpCode,
  AgentsPeerLinksTag,
  AgentsSettingsPatch,
} from "../../domain/settings/AgentsModel.ts";

/**
 * Commands several Agents sections issue. Each ends in an `Outcome` (the error text, or null) so
 * callers map it to their own message with `Command.map`.
 */
export const Outcome = Schema.NullOr(Schema.String);

export const outcome = (effect: Effect.Effect<unknown, SettingsAgentsApi.SettingsAgentsError>) =>
  effect.pipe(
    Effect.as(null),
    Effect.catch((error) => Effect.succeed(SettingsAgentsApi.settingsAgentsErrorText(error))),
  );

export class SaveAgentsSettings extends Command.Service<SaveAgentsSettings>()(
  "settings-agents/SaveAgentsSettings",
  {
    args: { patch: AgentsSettingsPatch },
    success: Outcome,
    mode: "queue",
    invalidates: () => [AgentsEnvironmentTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ patch }) => outcome(api.updateSettings(patch));
    }),
  );
}

export class MutateProviderInstance extends Command.Service<MutateProviderInstance>()(
  "settings-agents/MutateProviderInstance",
  {
    args: { mutation: ProviderInstanceMutation },
    success: Outcome,
    mode: "queue",
    invalidates: () => [AgentsEnvironmentTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ mutation }) => outcome(api.mutateProviderInstance(mutation));
    }),
  );
}

export class RefreshProviders extends Command.Service<RefreshProviders>()(
  "settings-agents/RefreshProviders",
  {
    args: { instanceId: Schema.NullOr(ProviderInstanceId) },
    success: Outcome,
    invalidates: () => [AgentsEnvironmentTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ instanceId }) => outcome(api.refreshProviders(instanceId));
    }),
  );
}

export class UpdateProvider extends Command.Service<UpdateProvider>()(
  "settings-agents/UpdateProvider",
  {
    args: { driver: Schema.String, instanceId: ProviderInstanceId },
    success: Outcome,
    invalidates: () => [AgentsEnvironmentTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return (input) => outcome(api.updateProvider(input));
    }),
  );
}

export const AuthOutcome = Schema.Struct({
  state: Schema.NullOr(AgentsAuthState),
  error: Schema.NullOr(Schema.String),
});

export const authOutcome = (
  effect: Effect.Effect<AgentsAuthState, SettingsAgentsApi.SettingsAgentsError>,
) =>
  effect.pipe(
    Effect.map((state) => ({ state, error: null })),
    Effect.catch((error) =>
      Effect.succeed({ state: null, error: SettingsAgentsApi.settingsAgentsErrorText(error) }),
    ),
  );

export const ProviderAuthAction = Schema.Literals(["read", "start", "accept", "cancel", "logout"]);

export class RunProviderAuth extends Command.Service<RunProviderAuth>()(
  "settings-agents/RunProviderAuth",
  {
    args: {
      action: ProviderAuthAction,
      instanceId: ProviderInstanceId,
      flowId: Schema.NullOr(Schema.String),
      interactionId: Schema.NullOr(Schema.String),
    },
    success: AuthOutcome,
    invalidates: () => [AgentsEnvironmentTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ action, instanceId, flowId, interactionId }) => {
        switch (action) {
          case "read":
            return authOutcome(api.providerAuthState(instanceId));
          case "start":
            return authOutcome(api.startProviderAuth(instanceId));
          case "accept":
            return authOutcome(
              api.acceptProviderAuthBrowser({
                instanceId,
                flowId: flowId ?? "",
                interactionId: interactionId ?? "",
              }),
            );
          case "cancel":
            return authOutcome(api.cancelProviderAuth({ instanceId, flowId: flowId ?? "" }));
          case "logout":
            return authOutcome(api.logoutProvider(instanceId));
        }
      };
    }),
  );
}

export const AccessAction = Schema.Literals([
  "revokePairingLink",
  "revokeClientSession",
  "revokeOtherClientSessions",
  "revokeConnectDevice",
  "approveConnectDevice",
]);

export class RunAccessAction extends Command.Service<RunAccessAction>()(
  "settings-agents/RunAccessAction",
  {
    args: { action: AccessAction, id: Schema.String },
    success: Outcome,
    invalidates: () => [AgentsAccessTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ action, id }) => {
        switch (action) {
          case "revokePairingLink":
            return outcome(api.revokePairingLink(id));
          case "revokeClientSession":
            return outcome(api.revokeClientSession(id));
          case "revokeOtherClientSessions":
            return outcome(api.revokeOtherClientSessions);
          case "revokeConnectDevice":
            return outcome(api.revokeConnectDevice(id));
          case "approveConnectDevice":
            return outcome(api.approveConnectDevice(id));
        }
      };
    }),
  );
}

const PairingOutcome = Schema.Struct({
  created: Schema.NullOr(AgentsCreatedPairing),
  error: Schema.NullOr(Schema.String),
});

export class CreatePairingLink extends Command.Service<CreatePairingLink>()(
  "settings-agents/CreatePairingLink",
  {
    args: { label: Schema.NullOr(Schema.String), scopes: Schema.Array(Schema.String) },
    success: PairingOutcome,
    invalidates: () => [AgentsAccessTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ label, scopes }) =>
        api
          .createPairingLink({
            label,
            scopes: scopes as Parameters<typeof api.createPairingLink>[0]["scopes"],
          })
          .pipe(
            Effect.map((created) => ({ created, error: null })),
            Effect.catch((error) =>
              Effect.succeed({
                created: null,
                error: SettingsAgentsApi.settingsAgentsErrorText(error),
              }),
            ),
          );
    }),
  );
}

const McpCodeOutcome = Schema.Struct({
  code: Schema.NullOr(AgentsMcpCode),
  error: Schema.NullOr(Schema.String),
});

export class MintMcpCode extends Command.Service<MintMcpCode>()("settings-agents/MintMcpCode", {
  args: { access: AuthMcpClientAccess },
  success: McpCodeOutcome,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ access }) =>
        api.mintMcpCode(access).pipe(
          Effect.map((code) => ({ code, error: null })),
          Effect.catch((error) =>
            Effect.succeed({ code: null, error: SettingsAgentsApi.settingsAgentsErrorText(error) }),
          ),
        );
    }),
  );
}

export class UnlinkPeer extends Command.Service<UnlinkPeer>()("settings-agents/UnlinkPeer", {
  args: { environmentId: EnvironmentId },
  success: Outcome,
  invalidates: () => [AgentsPeerLinksTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ environmentId }) => outcome(api.unlinkPeer(environmentId));
    }),
  );
}

export const DeviceAction = Schema.Literals([
  "enableHub",
  "disableHub",
  "enableAgent",
  "disableAgent",
  "inspect",
  "updateHub",
  "updateAgent",
]);

export class RunDeviceAction extends Command.Service<RunDeviceAction>()(
  "settings-agents/RunDeviceAction",
  {
    args: { action: DeviceAction },
    success: Outcome,
    invalidates: () => [AgentsDevicesTag, AgentsEnvironmentTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ action }) => {
        switch (action) {
          case "enableHub":
            return outcome(api.configureDevices({ enabled: true }));
          case "disableHub":
            return outcome(api.configureDevices({ enabled: false, agentAccessEnabled: false }));
          case "enableAgent":
            return outcome(api.configureDevices({ agentAccessEnabled: true }));
          case "disableAgent":
            return outcome(api.configureDevices({ agentAccessEnabled: false }));
          case "inspect":
            return outcome(api.inspectDeviceTools);
          case "updateHub":
            return outcome(api.updateDeviceTool("hub"));
          case "updateAgent":
            return outcome(api.updateDeviceTool("agent"));
        }
      };
    }),
  );
}

export class LinkPeer extends Command.Service<LinkPeer>()("settings-agents/LinkPeer", {
  args: { url: Schema.String, pairingCode: Schema.String, access: AuthMcpClientAccess },
  success: Outcome,
  invalidates: () => [AgentsPeerLinksTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return (input) => outcome(api.linkPeer(input));
    }),
  );
}
