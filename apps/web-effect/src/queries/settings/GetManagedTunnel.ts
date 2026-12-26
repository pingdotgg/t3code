import { EnvironmentCloudLinkStateResult } from "@t3tools/contracts/environmentHttp";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Query from "effect/ui/Query";

import { CloudEnvironmentLinkError } from "@t3tools/client-runtime/cloud-link";
import { T3Connect } from "../../services/T3Connect.ts";

/**
 * Whether an environment is linked to T3 Connect, and its managed tunnel if so. `null` when the
 * environment can't say. Invalidate it after linking or unlinking.
 */
export class GetManagedTunnel extends Query.Service<GetManagedTunnel>()(
  "connections/GetManagedTunnel",
  {
    args: { environmentId: EnvironmentId },
    success: Schema.NullOr(EnvironmentCloudLinkStateResult),
    error: CloudEnvironmentLinkError,
    staleTime: "0 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const connect = yield* T3Connect;
      return ({ environmentId }) => connect.linkState(environmentId);
    }),
  );
}
