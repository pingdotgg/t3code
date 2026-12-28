import * as SqliteClient from "@effect/sql-sqlite-do/SqliteClient";
import * as Cloudflare from "@alchemy.run/cloudflare";
import type * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";

import type { Watermark } from "./accountCopy.ts";
import * as PermissionWatermarkStore from "./PermissionWatermarkStore.ts";

export const WATERMARK_OBJECT_NAME = "permissions";

export class PermissionWatermarkObject extends Cloudflare.DurableObject<
  PermissionWatermarkObject,
  {
    /** Returns the watermark this one replaced, if any. An older one changes nothing. */
    readonly advance: (
      watermark: Watermark,
    ) => Effect.Effect<Watermark | null, never, Alchemy.RuntimeContext>;
    readonly read: () => Effect.Effect<Watermark | null, never, Alchemy.RuntimeContext>;
  }
>()("PermissionWatermarkObject") {}

export const layer = PermissionWatermarkObject.make(
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState;
    return Effect.gen(function* () {
      const layerSql = SqliteClient.layer({ storage: state.raw.storage });
      const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(Effect.provide(layerSql), Effect.orDie);
      yield* run(PermissionWatermarkStore.migrate);
      return {
        advance: (watermark: Watermark) => run(PermissionWatermarkStore.advance(watermark)),
        read: () => run(PermissionWatermarkStore.read),
      };
    });
  }),
);
