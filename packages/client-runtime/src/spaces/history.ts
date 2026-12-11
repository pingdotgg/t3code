import {
  SpaceCursorStaleError,
  SpaceLimitExceededError,
  SpaceMutationId,
  SpaceServiceError,
  SpaceValidationError,
  type SpaceBlockId,
  type SpacePageGetResult,
  type SpacePageRestoreRevisionInput,
  type SpacePageRestoreRevisionResult,
  type SpacePageRevisionDiffResult,
  type SpacePageRevisionEntry,
  type SpacePageRevisionsResult,
} from "@t2code/contracts/spaces";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import { errorI18nMessage, resolveMarkedText, type Marked } from "../errors/translatable.ts";

const isStale = Schema.is(SpaceCursorStaleError);
const isLimit = Schema.is(SpaceLimitExceededError);
const isValidation = Schema.is(SpaceValidationError);
const isServiceError = Schema.is(SpaceServiceError);

/**
 * The retained versions newest first. A version can come back only while every newer version is
 * listed too, because restoring replays their preimages.
 */
export function spaceHistoryEntries(result: SpacePageRevisionsResult): readonly {
  readonly entry: SpacePageRevisionEntry;
  readonly current: boolean;
  readonly restorable: boolean;
}[] {
  let contiguous = true;
  return result.entries.map((entry, index) => {
    contiguous = contiguous && entry.revision === result.revision - index;
    const current = entry.revision === result.revision;
    return { entry, current, restorable: contiguous && !current };
  });
}

/** How many of the listed changes of a comparison fall into each kind. */
export function spaceRevisionChangeCounts(diff: SpacePageRevisionDiffResult): {
  readonly changed: number;
  readonly added: number;
  readonly removed: number;
  readonly moved: number;
} {
  const counts = { changed: 0, added: 0, removed: 0, moved: 0 };
  if (diff.status === "ready") for (const { change } of diff.changes) counts[change] += 1;
  return counts;
}

/** Copy for a failed comparison or restore. */
export function spaceHistoryErrorMessage(error: unknown): Marked {
  if (isStale(error)) return msg("The page changed. Open the version again.");
  if (isLimit(error) && (error.limit === "maxMutationNodes" || error.limit === "maxMutationBytes"))
    return msg("This version changes too many blocks to restore at once.");
  if (isValidation(error)) {
    if (error.reason === "invalid_recovery_state") return msg("This version is no longer kept.");
    if (error.reason === "trashed") return msg("Restore the page from Trash first.");
  }
  const marked = errorI18nMessage(error);
  if (marked !== undefined)
    return marked.length === 1 && marked[0] !== undefined ? marked[0] : resolveMarkedText(marked);
  return msg("Couldn't restore this version.");
}

interface RestoreSpacePageRevisionDeps {
  readonly getPage: (input: {
    readonly environmentId: SpacePageRestoreRevisionInput["environmentId"];
    readonly pageId: SpacePageRestoreRevisionInput["pageId"];
  }) => Promise<Pick<SpacePageGetResult, "mutationAdmission">>;
  readonly restore: (
    input: SpacePageRestoreRevisionInput,
  ) => Promise<SpacePageRestoreRevisionResult>;
  readonly newId: () => string;
}

/**
 * Restores a version as a new revision. A transport failure is retried once with the same mutation
 * id, so a request that did land is answered from its receipt; a Spaces error is final.
 */
export async function restoreSpacePageRevision(
  input: {
    readonly environmentId: SpacePageRestoreRevisionInput["environmentId"];
    readonly pageId: SpacePageRestoreRevisionInput["pageId"];
    readonly revision: number;
    readonly expectedRevision: number;
    readonly throughRevision?: number;
    readonly blockIds?: readonly SpaceBlockId[];
  },
  deps: RestoreSpacePageRevisionDeps,
): Promise<SpacePageRestoreRevisionResult> {
  const { mutationAdmission } = await deps.getPage({
    environmentId: input.environmentId,
    pageId: input.pageId,
  });
  const request: SpacePageRestoreRevisionInput = {
    ...input,
    mutationId: SpaceMutationId.make(deps.newId()),
    receiptEpoch: mutationAdmission.epoch,
  };
  try {
    return await deps.restore(request);
  } catch (error) {
    if (isServiceError(error)) throw error;
    return await deps.restore(request);
  }
}
