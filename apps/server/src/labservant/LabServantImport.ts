import type {
  LabServantError,
  LabServantImportCandidate,
  LabServantImportReport,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { notImplementedFn } from "./lib/notImplemented.ts";

/**
 * Adopts LS Manager's state file. The old file is only read. Imported state goes
 * through `LabServantStore.migrateState` and `recoverInterruptedJobs` like native
 * state (A9), and import refuses while LS Manager runs or state already exists.
 */
export class LabServantImport extends Context.Service<
  LabServantImport,
  {
    readonly candidates: (paths?: ReadonlyArray<string>) => Effect.Effect<
      {
        readonly candidates: ReadonlyArray<LabServantImportCandidate>;
        readonly defaultPath: string | null;
      },
      LabServantError
    >;
    readonly run: (input: {
      readonly stateFile: string;
      readonly dryRun: boolean;
    }) => Effect.Effect<LabServantImportReport, LabServantError>;
  }
>()("t3/labservant/LabServantImport") {}

// T5 replaces this stub.
export const layer = Layer.succeed(
  LabServantImport,
  LabServantImport.of({ candidates: notImplementedFn, run: notImplementedFn }),
);
