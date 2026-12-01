import type { LabServantError, LabServantHostApp } from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { notImplementedFn } from "./lib/notImplemented.ts";

/** Opens Finder or TablePlus on the server's machine; `unavailable-on-machine` elsewhere. */
export class LabServantHost extends Context.Service<
  LabServantHost,
  {
    readonly open: (target: string, app: LabServantHostApp) => Effect.Effect<void, LabServantError>;
  }
>()("t3/labservant/LabServantHost") {}

// T5 replaces this stub.
export const layer = Layer.succeed(LabServantHost, LabServantHost.of({ open: notImplementedFn }));
