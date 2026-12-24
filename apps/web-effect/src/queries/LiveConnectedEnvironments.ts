import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Query from "effect/ui/Query";

import * as Environments from "../services/Environments.ts";

export const ConnectedEnvironment = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
});
export type ConnectedEnvironment = typeof ConnectedEnvironment.Type;

/** The environments this client is connected to, each with the label it shows. */
export class LiveConnectedEnvironments extends Query.StreamService<LiveConnectedEnvironments>()(
  "environments/LiveConnectedEnvironments",
  { args: {}, success: Schema.Array(ConnectedEnvironment) },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const environments = yield* Environments.Environments;
      return () =>
        environments.entries.pipe(
          Stream.map((entries) =>
            entries
              .filter((entry) => entry.phase === "connected")
              .map((entry) => ({
                environmentId: entry.environmentId,
                label: Environments.environmentDisplayLabel(entry, entries),
              })),
          ),
        );
    }),
  );
}
