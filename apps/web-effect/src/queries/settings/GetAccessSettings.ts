import * as Query from "effect/ui/Query";
import { MarkedText } from "@t3tools/client-runtime/errors";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentCloudLinkStateResult } from "@t3tools/contracts/environmentHttp";
import { RelayManagedEndpointProviderKind } from "@t3tools/contracts/relay";
import { ServerConfig as ServerConfigSchema } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";

import { CloudLinkTag } from "../../components/cloud/t3ConnectCommands.ts";
import { AgentsEnvironmentTag } from "../../domain/settings/AgentsModel.ts";
import * as EnvironmentServices from "../../services/EnvironmentServices.ts";
import * as ServerConfig from "../../services/ServerConfig.ts";
import * as T3Connect from "../../services/T3Connect.ts";

/** The part of client-runtime's `AccessSettingsEnvironment` an environment reports live. */
export const AccessSettingsMember = Schema.Struct({
  environmentId: EnvironmentId,
  config: Schema.NullOr(ServerConfigSchema.mapFields(Struct.omit(["providers"]))),
  relayProviderKind: Schema.optional(RelayManagedEndpointProviderKind),
  connection: Schema.Struct({ throughTunnel: Schema.Boolean, needsTunnel: Schema.Boolean }),
});
export type AccessSettingsMember = typeof AccessSettingsMember.Type;

/**
 * Each connected environment's settings, relay endpoint and tunnel use, as apps/web's
 * createAccessSettingsAtom reads them; the link state is `GetCloudLinkStates`.
 */
export class GetAccessSettings extends Query.StreamService<GetAccessSettings>()(
  "settings-access/GetAccessSettings",
  {
    args: { connected: Schema.Array(EnvironmentId) },
    success: Schema.Array(AccessSettingsMember),
    tags: [AgentsEnvironmentTag, CloudLinkTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const connect = yield* T3Connect.T3Connect;
      const context = yield* Effect.context<
        ServerConfig.ServerConfig | EnvironmentServices.EnvironmentServices
      >();
      const config = (environmentId: EnvironmentId) =>
        Stream.unwrap(
          EnvironmentServices.inEnvironment(environmentId)(
            Effect.map(ServerConfig.ServerConfig, (service) => service.config),
          ),
        ).pipe(
          Stream.provideContext(context),
          Stream.map(({ providers: _, ...rest }) => rest),
          Stream.catchCause(() => Stream.succeed(null)),
        );
      const providerKind = (environmentId: EnvironmentId) =>
        connect.discovery.pipe(
          Stream.map(
            (state) => state.environments.get(environmentId)?.environment.endpoint.providerKind,
          ),
          Stream.changes,
        );
      const follow = (environmentId: EnvironmentId) =>
        Stream.unwrap(
          Effect.map(connect.tunnelUse(environmentId), (connection) =>
            Stream.zipLatest(config(environmentId), providerKind(environmentId)).pipe(
              Stream.map(([config, relayProviderKind]): AccessSettingsMember => ({
                environmentId,
                config,
                ...(relayProviderKind === undefined ? {} : { relayProviderKind }),
                connection,
              })),
            ),
          ),
        );
      return ({ connected }) =>
        connected.length === 0
          ? Stream.succeed<ReadonlyArray<AccessSettingsMember>>([])
          : Stream.zipLatestAll(...connected.map(follow));
    }),
  );
}

export const CloudLinkRead = Schema.Struct({
  environmentId: EnvironmentId,
  link: Schema.NullOr(EnvironmentCloudLinkStateResult),
  failure: Schema.NullOr(MarkedText),
});
export type CloudLinkRead = typeof CloudLinkRead.Type;

/** The T3 Connect link of each environment whose session may read it, each answer on its own. */
export class GetCloudLinkStates extends Query.Service<GetCloudLinkStates>()(
  "settings-access/GetCloudLinkStates",
  {
    args: { environmentIds: Schema.Array(EnvironmentId) },
    success: Schema.Array(CloudLinkRead),
    staleTime: "5 seconds",
    // The server rechecks reachability when the tunnel's 30 s readiness poll changes.
    refetchInterval: "30 seconds",
    tags: [CloudLinkTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const connect = yield* T3Connect.T3Connect;
      return ({ environmentIds }) =>
        Effect.forEach(
          environmentIds,
          (environmentId) =>
            connect.linkState(environmentId).pipe(
              Effect.map((link): CloudLinkRead => ({ environmentId, link, failure: null })),
              Effect.catch((error) =>
                Effect.succeed<CloudLinkRead>({
                  environmentId,
                  link: null,
                  failure: error.i18nMessage,
                }),
              ),
            ),
          { concurrency: "unbounded" },
        );
    }),
  );
}
