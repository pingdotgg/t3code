import { LABSERVANT_WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as LabServant from "./LabServant.ts";

const WEB_CALLER: LabServant.LabServantCaller = { _tag: "web" };

/** The four WebSocket handlers: decode (by the RPC schema), call the facade, pass its errors on. */
export const handlers = Effect.gen(function* () {
  const labservant = yield* LabServant.LabServant;
  return {
    [LABSERVANT_WS_METHODS.subscribe]: (_input: object) => labservant.changes,
    [LABSERVANT_WS_METHODS.subscribeOutput]: labservant.output,
    [LABSERVANT_WS_METHODS.read]: labservant.read,
    [LABSERVANT_WS_METHODS.act]: (input: Parameters<LabServant.LabServant["Service"]["act"]>[0]) =>
      labservant.act(input, WEB_CALLER),
  };
});
