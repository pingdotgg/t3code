import { Command, Query } from "effect/ui";
import { SshDeviceHostConfig, EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";
import {
  AgentsDeviceHosts,
  AgentsDeviceHostsPatch,
  AgentsDeviceHostsTag,
  AgentsEasAccount,
  AgentsSimlockIdentity,
} from "../../domain/settings/AgentsDevicesModel.ts";
import { Outcome, outcome } from "./AgentsCommands.ts";
import { AgentsDevicesTag } from "../../domain/settings/AgentsModel.ts";

export class GetAgentsDeviceHosts extends Query.Service<GetAgentsDeviceHosts>()(
  "settings-agents/GetAgentsDeviceHosts",
  {
    args: { environmentId: Schema.NullOr(EnvironmentId) },
    success: AgentsDeviceHosts,
    error: Schema.String,
    staleTime: "30 seconds",
    tags: [AgentsDeviceHostsTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return () => api.deviceHosts.pipe(Effect.mapError(SettingsAgentsApi.settingsAgentsErrorText));
    }),
  );
}

export class SaveDeviceHosts extends Command.Service<SaveDeviceHosts>()(
  "settings-agents/SaveDeviceHosts",
  {
    args: { patch: AgentsDeviceHostsPatch },
    success: Outcome,
    mode: "queue",
    invalidates: () => [AgentsDeviceHostsTag, AgentsDevicesTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ patch }) => outcome(api.saveDeviceHosts(patch));
    }),
  );
}

export class RetryDeviceHost extends Command.Service<RetryDeviceHost>()(
  "settings-agents/RetryDeviceHost",
  { args: { hostId: Schema.String }, success: Outcome, invalidates: () => [AgentsDevicesTag] },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ hostId }) => outcome(api.retryDeviceHost(hostId));
    }),
  );
}

const CheckOutcome = Schema.Struct({
  ok: Schema.Boolean,
  hubInstalled: Schema.Boolean,
  detail: Schema.NullOr(Schema.String),
});

export class TestSshDeviceHost extends Command.Service<TestSshDeviceHost>()(
  "settings-agents/TestSshDeviceHost",
  { args: { host: SshDeviceHostConfig }, success: CheckOutcome },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ host }) =>
        api.testSshDeviceHost(host).pipe(
          Effect.map(({ hubInstalled, detail }) => ({ ok: true, hubInstalled, detail })),
          Effect.catch((error) =>
            Effect.succeed({
              ok: false,
              hubInstalled: false,
              detail: SettingsAgentsApi.settingsAgentsErrorText(error),
            }),
          ),
        );
    }),
  );
}

export class CheckEasAccount extends Command.Service<CheckEasAccount>()(
  "settings-agents/CheckEasAccount",
  {
    args: {
      hostId: Schema.NullOr(Schema.String),
      accessToken: Schema.NullOr(Schema.Redacted(Schema.String)),
    },
    success: Schema.Struct({
      account: Schema.NullOr(AgentsEasAccount),
      error: Schema.NullOr(Schema.String),
    }),
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ hostId, accessToken }) =>
        api
          .checkEasAccount({
            ...(hostId === null ? {} : { hostId }),
            ...(accessToken === null ? {} : { accessToken }),
          })
          .pipe(
            Effect.map((account) => ({ account, error: null })),
            Effect.catch((error) =>
              Effect.succeed({
                account: null,
                error: SettingsAgentsApi.settingsAgentsErrorText(error),
              }),
            ),
          );
    }),
  );
}

export class CheckSimlockIdentity extends Command.Service<CheckSimlockIdentity>()(
  "settings-agents/CheckSimlockIdentity",
  {
    args: {
      gatewayUrl: Schema.String,
      hostId: Schema.NullOr(Schema.String),
      agentToken: Schema.NullOr(Schema.Redacted(Schema.String)),
    },
    success: Schema.Struct({
      identity: Schema.NullOr(AgentsSimlockIdentity),
      error: Schema.NullOr(Schema.String),
    }),
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ gatewayUrl, hostId, agentToken }) =>
        api
          .checkSimlockIdentity({
            gatewayUrl,
            ...(hostId === null ? {} : { hostId }),
            ...(agentToken === null ? {} : { agentToken }),
          })
          .pipe(
            Effect.map((identity) => ({ identity, error: null })),
            Effect.catch((error) =>
              Effect.succeed({
                identity: null,
                error: SettingsAgentsApi.settingsAgentsErrorText(error),
              }),
            ),
          );
    }),
  );
}

export class CopyAgentsText extends Command.Service<CopyAgentsText>()(
  "settings-agents/CopyAgentsText",
  {
    args: { text: Schema.String, label: Schema.String },
    success: Schema.Struct({ label: Schema.String, error: Schema.NullOr(Schema.String) }),
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ text, label }) =>
        api.copyText(text).pipe(
          Effect.as({ label, error: null }),
          Effect.catchTags({
            AgentsClipboardError: (error) => Effect.succeed({ label, error: error.message }),
          }),
        );
    }),
  );
}
