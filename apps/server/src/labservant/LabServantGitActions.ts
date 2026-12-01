import type { LabServantGitOp, LabServantJobSummary, LabServantError } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import type * as Effect from "effect/Effect";

import { notImplementedFn } from "./lib/notImplemented.ts";

export interface GitActionInput {
  readonly op: Exclude<LabServantGitOp, "master">;
  readonly branch?: string;
  readonly ref?: string;
  readonly create?: boolean;
  /** Run new migrations after the checkout moves; defaults to true. */
  readonly migrate?: boolean;
}

/**
 * Git jobs that move or update an environment checkout and then sync dependencies,
 * caches and the schema (`LabServantSync.syncAfterChange`). Back to master is
 * `LabServantCommitTests.backToMaster`.
 */
export class LabServantGitActions extends Context.Service<
  LabServantGitActions,
  {
    readonly run: (
      environmentId: string,
      input: GitActionInput,
    ) => Effect.Effect<LabServantJobSummary, LabServantError>;
  }
>()("t3/labservant/LabServantGitActions") {}

// T2 replaces this stub.
export const layer = Layer.succeed(
  LabServantGitActions,
  LabServantGitActions.of({ run: notImplementedFn }),
);
