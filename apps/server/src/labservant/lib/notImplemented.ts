import { LabServantRefusal } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

/** What a feature service answers until its task replaces the stub. */
export const notImplemented = Effect.fail(new LabServantRefusal({ reason: "not-implemented" }));

/** `notImplemented` for a method of any arity. */
export const notImplementedFn = Effect.fn("LabServant.notImplemented")(function* (
  ..._args: ReadonlyArray<unknown>
) {
  return yield* new LabServantRefusal({ reason: "not-implemented" });
});
