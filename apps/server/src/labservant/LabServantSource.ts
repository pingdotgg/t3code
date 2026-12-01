import type { LabServantError, LabServantJobSummary } from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { notImplemented } from "./lib/notImplemented.ts";

/**
 * Fast-forwards the source checkout's master, restores build artifacts, checks the
 * manifest and migrates. Commits `sourceReady: false` before the fast-forward (A3).
 * Port of `source.ts` and the source parts of `git.ts`.
 */
export class LabServantSource extends Context.Service<
  LabServantSource,
  { readonly update: Effect.Effect<LabServantJobSummary, LabServantError> }
>()("t3/labservant/LabServantSource") {}

// T5 replaces this stub.
export const layer = Layer.succeed(
  LabServantSource,
  LabServantSource.of({ update: notImplemented }),
);
