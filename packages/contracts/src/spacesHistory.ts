import * as Schema from "effect/Schema";

import { EnvironmentId, NonNegativeInt } from "./baseSchemas.ts";
import { SpaceBlock } from "./spacesBlockKinds.ts";
import { SpaceBlockId, SpacePageId, mutationAck, mutationInput } from "./spacesCore.ts";

export const SPACE_REVISION_DIFF_MAX_CHANGES = 200;
export const SPACE_AGENT_REVIEW_MAX_BLOCKS = 100;

export const SpacePageRevisionDiffInput = Schema.Struct({
  environmentId: EnvironmentId,
  pageId: SpacePageId,
  /** The version to compare from ("before"). */
  fromRevision: NonNegativeInt,
  /** Absent: the page's current revision ("after"). */
  toRevision: Schema.optionalKey(NonNegativeInt),
});
export type SpacePageRevisionDiffInput = typeof SpacePageRevisionDiffInput.Type;

export const SpaceRevisionBlockChange = Schema.Struct({
  blockId: SpaceBlockId,
  /** moved: the block sits on another page at one side (that side is null). */
  change: Schema.Literals(["added", "removed", "changed", "moved"]),
  /** State at fromRevision on this page. */
  before: Schema.NullOr(SpaceBlock),
  /** State at toRevision on this page. */
  after: Schema.NullOr(SpaceBlock),
});
export type SpaceRevisionBlockChange = typeof SpaceRevisionBlockChange.Type;

export const SpacePageRevisionDiffResult = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("ready"),
    pageId: SpacePageId,
    fromRevision: NonNegativeInt,
    toRevision: NonNegativeInt,
    /** Every changed block in the range. */
    total: NonNegativeInt,
    changes: Schema.Array(SpaceRevisionBlockChange).check(
      Schema.isMaxLength(SPACE_REVISION_DIFF_MAX_CHANGES),
    ),
    /** Changes were cut by count or by the response byte cap. */
    truncated: Schema.Boolean,
  }),
  Schema.Struct({
    status: Schema.Literal("unavailable"),
    pageId: SpacePageId,
    reason: Schema.Literals(["expired", "invalid_range"]),
  }),
]);
export type SpacePageRevisionDiffResult = typeof SpacePageRevisionDiffResult.Type;

export const SpacePageRestoreRevisionInput = Schema.Struct({
  ...mutationInput,
  pageId: SpacePageId,
  /** Restore the page body to its state at this revision. */
  revision: NonNegativeInt,
  /** The current revision the user previewed; a mismatch is a SpaceCursorStaleError. */
  expectedRevision: NonNegativeInt,
  /** Undo only the changes made after `revision` up to this one; later changes stay. Absent: expectedRevision. */
  throughRevision: Schema.optionalKey(NonNegativeInt),
  /** Only these blocks; absent: every block the range changed. */
  blockIds: Schema.optionalKey(
    Schema.Array(SpaceBlockId).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(SPACE_AGENT_REVIEW_MAX_BLOCKS),
    ),
  ),
}).check(
  Schema.makeFilter(
    (input) =>
      (input.throughRevision === undefined ||
        (input.throughRevision > input.revision &&
          input.throughRevision <= input.expectedRevision)) &&
      (input.blockIds === undefined || new Set(input.blockIds).size === input.blockIds.length),
  ),
);
export type SpacePageRestoreRevisionInput = typeof SpacePageRestoreRevisionInput.Type;

export const SpacePageRestoreRevisionResult = Schema.Struct({
  status: Schema.Literal("saved"),
  ...mutationAck,
  pageId: SpacePageId,
  /** The page revision after the restore; unchanged when nothing needed restoring. */
  revision: NonNegativeInt,
  /** Blocks written. */
  restored: NonNegativeInt,
  /** Blocks that could not come back. */
  skipped: NonNegativeInt,
});
export type SpacePageRestoreRevisionResult = typeof SpacePageRestoreRevisionResult.Type;
