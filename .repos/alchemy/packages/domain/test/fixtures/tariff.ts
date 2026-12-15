import * as Domain from "@alchemy.run/domain";
import * as RpcMiddleware from "effect/rpc/RpcMiddleware";
import * as Schema from "effect/Schema";
import { DurableDeferred } from "effect/workflow";

/** The rate a till charges at, which its middleware gives each command. */
export class Rate extends Domain.RequestContext<Rate>()(
  "Tariff/Rate",
  Schema.Struct({ percent: Schema.Int }),
) {}

export class Till extends RpcMiddleware.Service<Till, { provides: Rate }>()("Tariff/Till") {}

/** A constant the prover cannot build from its source: it is the value Node loaded. */
export const Approval = DurableDeferred.make("approval", {
  success: Schema.Literals(["approved", "expired"]),
});
