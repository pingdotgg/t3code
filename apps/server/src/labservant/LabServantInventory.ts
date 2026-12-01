import type { LabServantClient, LabServantError } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Option from "effect/Option";

import { notImplemented, notImplementedFn } from "./lib/notImplemented.ts";

export interface HerdSite {
  readonly name: string;
  readonly url: string;
  readonly path: string;
  readonly php: string;
  readonly secured: boolean;
}

export interface Inventory {
  /** The database the source checkout's .env names. */
  readonly sourceDatabase: string;
  readonly clients: ReadonlyArray<LabServantClient>;
  /** Herd sites; empty without Herd. */
  readonly sites: ReadonlyArray<HerdSite>;
  readonly freeBytes: number | null;
  readonly collectedAt: string;
}

/** Client databases and sizes, Herd sites and free disk. Port of LS Manager's `system.ts`. */
export class LabServantInventory extends Context.Service<
  LabServantInventory,
  {
    /** Cached for 30 seconds unless `refresh`. */
    readonly collect: (refresh?: boolean) => Effect.Effect<Inventory, LabServantError>;
    /** The last inventory without waiting, if any. */
    readonly cached: Effect.Effect<Option.Option<Inventory>>;
    readonly invalidate: Effect.Effect<void>;
    /** A free city name for a new environment. */
    readonly suggestName: Effect.Effect<string, LabServantError>;
  }
>()("t3/labservant/LabServantInventory") {}

// T1 replaces this stub.
export const layer = Layer.succeed(
  LabServantInventory,
  LabServantInventory.of({
    collect: notImplementedFn,
    cached: Effect.succeedNone,
    invalidate: Effect.void,
    suggestName: notImplemented,
  }),
);
