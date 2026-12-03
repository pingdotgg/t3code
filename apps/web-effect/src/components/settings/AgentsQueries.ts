import { EnvironmentId } from "@t3tools/contracts";
import { Query } from "effect/ui";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";
import {
  AgentsAccess,
  AgentsAccessTag,
  AgentsDevicesTag,
  AgentsDeviceState,
  AgentsEnvironment,
  AgentsEnvironmentTag,
  AgentsPeerLink,
  AgentsPeerLinksTag,
  AgentsSourceControl,
  AgentsSourceControlTag,
} from "../../domain/settings/AgentsModel.ts";

export class GetAgentsEnvironment extends Query.Service<GetAgentsEnvironment>()(
  "settings-agents/GetAgentsEnvironment",
  {
    args: { environmentId: Schema.NullOr(EnvironmentId) },
    success: AgentsEnvironment,
    error: Schema.String,
    staleTime: "30 seconds",
    tags: [AgentsEnvironmentTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return () => api.environment.pipe(Effect.mapError(SettingsAgentsApi.settingsAgentsErrorText));
    }),
  );
}

export class GetAgentsAccess extends Query.Service<GetAgentsAccess>()(
  "settings-agents/GetAgentsAccess",
  {
    args: { environmentId: Schema.NullOr(EnvironmentId) },
    success: AgentsAccess,
    error: Schema.String,
    staleTime: "30 seconds",
    tags: [AgentsAccessTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return () => api.access.pipe(Effect.mapError(SettingsAgentsApi.settingsAgentsErrorText));
    }),
  );
}

export class GetAgentsPeerLinks extends Query.Service<GetAgentsPeerLinks>()(
  "settings-agents/GetAgentsPeerLinks",
  {
    args: { environmentId: Schema.NullOr(EnvironmentId) },
    success: Schema.Array(AgentsPeerLink),
    error: Schema.String,
    staleTime: "30 seconds",
    tags: [AgentsPeerLinksTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return () => api.peerLinks.pipe(Effect.mapError(SettingsAgentsApi.settingsAgentsErrorText));
    }),
  );
}

export class GetAgentsDevices extends Query.Service<GetAgentsDevices>()(
  "settings-agents/GetAgentsDevices",
  {
    args: { environmentId: Schema.NullOr(EnvironmentId) },
    success: AgentsDeviceState,
    error: Schema.String,
    staleTime: "30 seconds",
    tags: [AgentsDevicesTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return () => api.devices.pipe(Effect.mapError(SettingsAgentsApi.settingsAgentsErrorText));
    }),
  );
}

export class GetAgentsSourceControl extends Query.Service<GetAgentsSourceControl>()(
  "settings-agents/GetAgentsSourceControl",
  {
    args: { environmentId: Schema.NullOr(EnvironmentId) },
    success: AgentsSourceControl,
    error: Schema.String,
    staleTime: "30 seconds",
    tags: [AgentsSourceControlTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return () =>
        api.sourceControl.pipe(Effect.mapError(SettingsAgentsApi.settingsAgentsErrorText));
    }),
  );
}
