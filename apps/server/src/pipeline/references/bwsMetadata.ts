import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Bws from "../../secrets/BwsBlindProxy.ts";

export class BwsMetadata extends Context.Service<
  BwsMetadata,
  Pick<Bws.BwsBlindProxy["Service"], "list">
>()("t3/pipeline/references/bwsMetadata") {}

export const layer = Layer.effect(
  BwsMetadata,
  Effect.gen(function* () {
    const { list } = yield* Bws.BwsBlindProxy;
    return { list };
  }),
);
