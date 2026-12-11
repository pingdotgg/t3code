import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Query } from "effect/ui";

import * as Environments from "../services/Environments.ts";

/** The origin an environment's server answers on, null while it has no address. */
export class LiveEnvironmentOrigin extends Query.StreamService<LiveEnvironmentOrigin>()(
  "environments/LiveEnvironmentOrigin",
  { args: { environmentId: EnvironmentId }, success: Schema.NullOr(Schema.String) },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const environments = yield* Environments.Environments;
      return ({ environmentId }) =>
        environments.entries.pipe(
          Stream.map((entries) => {
            const address = entries.find((entry) => entry.environmentId === environmentId)?.address;
            return address ? (URL.parse(address)?.origin ?? null) : null;
          }),
          Stream.changes,
        );
    }),
  );
}
