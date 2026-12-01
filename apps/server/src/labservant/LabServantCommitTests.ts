import type { LabServantError, LabServantJobSummary } from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { notImplementedFn } from "./lib/notImplemented.ts";
import type { StoredEnvironment } from "./LabServantStore.ts";

/** Tests on another commit and the return to master. Port of LS Manager's `commit-tests.ts`. */
export class LabServantCommitTests extends Context.Service<
  LabServantCommitTests,
  {
    /** Checks out `commit`, runs the tests and returns to master; records `pendingReturn` first. */
    readonly run: (
      environmentId: string,
      input: {
        readonly commit: string;
        readonly files?: ReadonlyArray<string>;
        readonly filter?: string;
      },
    ) => Effect.Effect<LabServantJobSummary, LabServantError>;
    readonly backToMaster: (
      environmentId: string,
      input: { readonly migrate?: boolean },
    ) => Effect.Effect<LabServantJobSummary, LabServantError>;
    /** Repair pass: finishes a `pendingReturn` left by a stop or crash. */
    readonly recover: (
      env: StoredEnvironment,
    ) => Effect.Effect<LabServantJobSummary, LabServantError>;
  }
>()("t3/labservant/LabServantCommitTests") {}

// T2 replaces this stub.
export const layer = Layer.succeed(
  LabServantCommitTests,
  LabServantCommitTests.of({
    run: notImplementedFn,
    backToMaster: notImplementedFn,
    recover: notImplementedFn,
  }),
);
