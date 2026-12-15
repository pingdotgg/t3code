import * as Context from "effect/Context";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as SqlError from "effect/sql/SqlError";

import { KeyValues, layerKeyValues } from "../workflows/stepServices.ts";

export class FactoryStatus extends Context.Service<
  FactoryStatus,
  { readonly read: () => Effect.Effect<string | null> }
>()("t3/factory/FactoryStatus") {}

const MAX_STATUS_BYTES = 64 * 1024;

export const isMissingWorkflowStore = (cause: Cause.Cause<unknown>): boolean => {
  if (Cause.hasInterrupts(cause)) return false;
  const squashed = Cause.squash(cause);
  const seen = new Set<unknown>();
  const stack: Array<unknown> = [squashed];
  while (stack.length > 0) {
    const value = stack.pop();
    if (typeof value === "string") {
      if (/no such table\s*:?\s*(?:main\.)?workflow_store\b/i.test(value)) return true;
    }
    if (!Predicate.isObject(value) || seen.has(value)) continue;
    seen.add(value);
    if (SqlError.isSqlError(value) || value instanceof Error) {
      if (typeof (value as { readonly message?: unknown }).message === "string") {
        const message = (value as { readonly message: string }).message;
        if (/no such table\s*:?\s*(?:main\.)?workflow_store\b/i.test(message)) return true;
      }
    }
    for (const key of Reflect.ownKeys(value)) {
      stack.push((value as Record<PropertyKey, unknown>)[key]);
    }
  }
  return false;
};

const make = Effect.gen(function* () {
  const keyValues = yield* KeyValues;
  const read = Effect.fn("FactoryStatus.read")(function* () {
    const value = yield* keyValues.get("factory.status").pipe(
      Effect.catchCauseIf(isMissingWorkflowStore, () => Effect.undefined),
      Effect.orDie,
    );
    if (value === undefined) return null;
    return Buffer.byteLength(value, "utf8") <= MAX_STATUS_BYTES ? value : null;
  });
  return FactoryStatus.of({ read });
});

export const layer = Layer.effect(FactoryStatus, make).pipe(Layer.provide(layerKeyValues));
