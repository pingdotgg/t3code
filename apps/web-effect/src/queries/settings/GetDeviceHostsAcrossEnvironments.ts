import * as Query from "effect/ui/Query";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as Environments from "../../services/Environments.ts";
import * as EnvironmentServices from "../../services/EnvironmentServices.ts";
import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";
import { AgentsEnvironmentTag } from "../../domain/settings/AgentsModel.ts";
import {
  AgentsDeviceHosts,
  AgentsDeviceHostsTag,
} from "../../domain/settings/AgentsDevicesModel.ts";

export const DeviceHostsMember = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  hosts: AgentsDeviceHosts,
  /** apps/web leaves an environment with devices off out of the rows: its switch says so. */
  devicesEnabled: Schema.Boolean,
});
export type DeviceHostsMember = typeof DeviceHostsMember.Type;

/**
 * Each selected environment's saved device hosts, as apps/web's DeviceSourcesSettings reads its
 * members: the environment in scope, or every connected one when all of them are. An environment
 * whose settings can't be read is left out, as apps/web leaves out one without a server config.
 */
export class GetDeviceHostsAcrossEnvironments extends Query.Service<GetDeviceHostsAcrossEnvironments>()(
  "settings-agents/GetDeviceHostsAcrossEnvironments",
  {
    /** `connected` keys the read on the machines connected now; the read finds them itself. */
    args: { environmentId: Schema.NullOr(EnvironmentId), connected: Schema.Array(EnvironmentId) },
    success: Schema.Array(DeviceHostsMember),
    staleTime: "30 seconds",
    tags: [AgentsDeviceHostsTag, AgentsEnvironmentTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const environments = yield* Environments.Environments;
      const context = yield* Effect.context<
        SettingsAgentsApi.SettingsAgentsApi | EnvironmentServices.EnvironmentServices
      >();
      return ({ environmentId }) =>
        Effect.gen(function* () {
          const entries = Option.getOrElse(yield* Stream.runHead(environments.entries), () => []);
          const selected = entries.filter(
            (entry) =>
              entry.enabled !== false &&
              entry.phase === "connected" &&
              (environmentId === null || entry.environmentId === environmentId),
          );
          const members = yield* Effect.forEach(
            selected,
            (entry) =>
              EnvironmentServices.inEnvironment(entry.environmentId)(
                Effect.flatMap(Effect.service(SettingsAgentsApi.SettingsAgentsApi), (api) =>
                  Effect.all([
                    api.deviceHosts,
                    api.environment.pipe(
                      Effect.map((environment) => environment.enableDeviceSupport),
                      Effect.orElseSucceed(() => true),
                    ),
                  ]),
                ),
              ).pipe(
                Effect.map(([hosts, devicesEnabled]) =>
                  Option.some({
                    environmentId: entry.environmentId,
                    label: entry.label,
                    hosts,
                    devicesEnabled,
                  }),
                ),
                Effect.orElseSucceed(() => Option.none<DeviceHostsMember>()),
              ),
            { concurrency: "unbounded" },
          );
          return members.flatMap((member) => (Option.isSome(member) ? [member.value] : []));
        }).pipe(Effect.provideContext(context));
    }),
  );
}
