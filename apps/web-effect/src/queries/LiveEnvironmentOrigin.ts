import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Query from "effect/ui/Query";

import * as Environments from "../services/Environments.ts";

/**
 * The origin the environment's live connection answers on, relay routes included; null while
 * it is not connected.
 */
export class LiveEnvironmentOrigin extends Query.StreamService<LiveEnvironmentOrigin>()(
  "environments/LiveEnvironmentOrigin",
  { args: { environmentId: EnvironmentId }, success: Schema.NullOr(Schema.String) },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const environments = yield* Environments.Environments;
      // Entries change with the connection's phase and route, so each change re-reads it.
      return ({ environmentId }) =>
        environments.entries.pipe(
          Stream.mapEffect(() => environments.prepared(environmentId)),
          Stream.map((prepared) =>
            Option.match(prepared, {
              onNone: () => null,
              onSome: ({ httpBaseUrl }) => URL.parse(httpBaseUrl)?.origin ?? null,
            }),
          ),
          Stream.changes,
        );
    }),
  );
}
