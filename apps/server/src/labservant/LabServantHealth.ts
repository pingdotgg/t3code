import type {
  LabServantError,
  LabServantHealthSummary,
  LabServantHerdDiagnostics,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { notImplementedFn } from "./lib/notImplemented.ts";

/**
 * Cheap checks of whether a checkout is usable, without booting Laravel, plus Herd
 * diagnostics (a "not available" state off macOS). Port of `health.ts` and `herd.ts`.
 * Callers store results in LabServantObservations.
 */
export class LabServantHealth extends Context.Service<
  LabServantHealth,
  {
    /** `target` is an environment id or `"source"`. */
    readonly check: (target: string) => Effect.Effect<LabServantHealthSummary, LabServantError>;
    readonly herd: (
      environmentId: string,
    ) => Effect.Effect<LabServantHerdDiagnostics, LabServantError>;
  }
>()("t3/labservant/LabServantHealth") {}

// T4 replaces this stub.
export const layer = Layer.succeed(
  LabServantHealth,
  LabServantHealth.of({ check: notImplementedFn, herd: notImplementedFn }),
);
