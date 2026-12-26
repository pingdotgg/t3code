import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Query from "effect/ui/Query";

import * as Environments from "../services/Environments.ts";

/** client-runtime's environmentTurnedOff: the user switched this saved machine off. */
export class LiveEnvironmentTurnedOff extends Query.StreamService<LiveEnvironmentTurnedOff>()(
  "environments/LiveEnvironmentTurnedOff",
  { args: { environmentId: EnvironmentId }, success: Schema.Boolean },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const environments = yield* Environments.Environments;
      return ({ environmentId }) =>
        environments.entries.pipe(
          Stream.map(
            (entries) =>
              entries.find((entry) => entry.environmentId === environmentId)?.enabled === false,
          ),
          Stream.changes,
        );
    }),
  );
}
