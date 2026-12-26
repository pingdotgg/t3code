import * as Query from "effect/ui/Query";
import {
  DeviceHostStatus,
  DevicePlatformAvailability,
  type DeviceServiceState,
} from "@t3tools/contracts/device";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as DeviceApi from "../../services/DeviceApi.ts";
import * as Environments from "../../services/Environments.ts";
import * as EnvironmentServices from "../../services/EnvironmentServices.ts";

/** One environment's device hub as the device source rows read it (apps/web's DeviceServiceState). */
export const MemberDeviceState = Schema.Struct({
  environmentId: EnvironmentId,
  supportsHostRetry: Schema.Boolean,
  hosts: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      kind: Schema.String,
      platforms: Schema.Array(DevicePlatformAvailability),
    }),
  ),
  hostStatuses: Schema.Record(
    Schema.String,
    Schema.Struct({
      status: DeviceHostStatus,
      detail: Schema.NullOr(Schema.String),
      /** apps/web's incompleteListings: platforms whose device list may be missing some. */
      incomplete: Schema.Array(Schema.Literals(["ios", "android"])),
    }),
  ),
});
export type MemberDeviceState = typeof MemberDeviceState.Type;

const NONE_YET: Readonly<Record<string, MemberDeviceState>> = {};

const project = (environmentId: EnvironmentId, state: DeviceServiceState): MemberDeviceState => ({
  environmentId,
  supportsHostRetry: state.supportsHostRetry === true,
  hosts: state.hosts.map((host) => ({ id: host.id, kind: host.kind, platforms: host.platforms })),
  hostStatuses: Object.fromEntries(
    Object.entries(state.hostStatuses).map(([id, status]) => [
      id,
      {
        status: status.status,
        detail: status.detail ?? null,
        incomplete: (["ios", "android"] as const).filter(
          (platform) =>
            status.status === "ready" &&
            (status.incompletePlatforms?.includes(platform) === true ||
              (platform === "android" && status.androidDiscoveryIncomplete === true)),
        ),
      },
    ]),
  ),
});

/**
 * Each selected, connected environment's device hub state, live, as apps/web's
 * deviceHostStatesAtom: the environment in scope, or every connected one. An environment whose
 * hub can't be read is left out until it answers.
 */
export class LiveDeviceStatesAcrossEnvironments extends Query.StreamService<LiveDeviceStatesAcrossEnvironments>()(
  "settings/LiveDeviceStatesAcrossEnvironments",
  {
    /** `connected` keys the read on the machines connected now; the read finds them itself. */
    args: { environmentId: Schema.NullOr(EnvironmentId), connected: Schema.Array(EnvironmentId) },
    success: Schema.Array(MemberDeviceState),
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const environments = yield* Environments.Environments;
      const context = yield* Effect.context<
        DeviceApi.DeviceApi | EnvironmentServices.EnvironmentServices
      >();
      return ({ environmentId }) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const entries = Option.getOrElse(yield* Stream.runHead(environments.entries), () => []);
            const ids = entries
              .filter(
                (entry) =>
                  entry.enabled !== false &&
                  entry.phase === "connected" &&
                  (environmentId === null || entry.environmentId === environmentId),
              )
              .map((entry) => entry.environmentId);
            const states = ids.map((id) =>
              EnvironmentServices.streamInEnvironment(id)(
                Stream.unwrap(Effect.map(Effect.service(DeviceApi.DeviceApi), (api) => api.state)),
              ).pipe(
                Stream.map((state) => project(id, state)),
                Stream.catch(() => Stream.empty),
              ),
            );
            return Stream.mergeAll(states, { concurrency: "unbounded" }).pipe(
              Stream.scan(
                (): Readonly<Record<string, MemberDeviceState>> => NONE_YET,
                (byId, state) => ({ ...byId, [state.environmentId]: state }),
              ),
              Stream.map((byId) => ids.flatMap((id) => (byId[id] === undefined ? [] : [byId[id]]))),
            );
          }),
        ).pipe(Stream.provideContext(context));
    }),
  );
}
