import * as Query from "effect/ui/Query";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as Environments from "../../services/Environments.ts";

export const DeviceCheckTarget = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  connected: Schema.Boolean,
});
export type DeviceCheckTarget = typeof DeviceCheckTarget.Type;

/**
 * The environments a device host connection test runs from, as apps/web's settings scope picks
 * them: the one in scope, or every registered environment when all of them are.
 */
export class LiveDeviceCheckTargets extends Query.StreamService<LiveDeviceCheckTargets>()(
  "settings/LiveDeviceCheckTargets",
  {
    args: { environmentId: Schema.NullOr(EnvironmentId) },
    success: Schema.Array(DeviceCheckTarget),
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const environments = yield* Environments.Environments;
      return ({ environmentId }) =>
        environments.entries.pipe(
          Stream.map((entries) =>
            entries
              .filter(
                (entry) =>
                  entry.enabled !== false &&
                  (environmentId === null || entry.environmentId === environmentId),
              )
              .map((entry) => ({
                environmentId: entry.environmentId,
                label: entry.label,
                connected: entry.phase === "connected",
              })),
          ),
        );
    }),
  );
}
