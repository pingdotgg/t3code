import * as Effect from "effect/Effect";
import type * as SqlError from "effect/sql/SqlError";

import type { ExperimentalFeatureMigrationContribution } from "../product/FeatureMigrations.ts";
import ProjectionLinkedProjects from "./CoreFeatureMigrations/001_ProjectionLinkedProjects.ts";
import ProjectionThreadsSidebarHiddenIndex from "./CoreFeatureMigrations/003_ProjectionThreadsSidebarHiddenIndex.ts";
import PendingUserMessageRecoveryIndex from "./CoreFeatureMigrations/004_PendingUserMessageRecoveryIndex.ts";
import ProjectionStudioMainThread from "./CoreFeatureMigrations/005_ProjectionStudioMainThread.ts";

/**
 * Schema that exists only in Cue. It is versioned in its own
 * `cue.core` namespace of the feature migration ledger, so the core
 * migration list stays identical to upstream and upstream ids never collide
 * with fork-only ones. Names and versions match V1's, so a V1 database keeps
 * its history.
 */
export const CORE_FEATURE_MIGRATIONS: ExperimentalFeatureMigrationContribution<SqlError.SqlError> =
  {
    ownerId: "cue.core",
    namespace: "cue.core",
    migrations: [
      { version: 1, name: "ProjectionLinkedProjects", run: ProjectionLinkedProjects },
      // V1 stored the thread's unlink pin in a column; v2 keeps it in the thread record.
      { version: 2, name: "ProjectionThreadProjectLinksPinned", run: Effect.void },
      {
        version: 3,
        name: "ProjectionThreadsSidebarHiddenIndex",
        run: ProjectionThreadsSidebarHiddenIndex,
      },
      {
        version: 4,
        name: "PendingUserMessageRecoveryIndex",
        run: PendingUserMessageRecoveryIndex,
      },
      {
        version: 5,
        name: "ProjectionStudioMainThread",
        run: ProjectionStudioMainThread,
      },
    ],
  };
