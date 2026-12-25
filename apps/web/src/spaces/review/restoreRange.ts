import {
  restoreSpacePageRevision,
  spaceAgentRun,
  type SpaceAgentRun,
} from "@t2code/client-runtime/spaces";
import { executeAtomQuery, squashAtomCommandFailure } from "@t2code/client-runtime/state/runtime";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import {
  SpaceCursorStaleError,
  type SpaceBlockId,
  type SpacePageId,
  type SpacePageRestoreRevisionResult,
} from "@t2code/contracts/spaces";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { spacesEnvironment } from "~/state/spaces";
import { saveOpenDocument } from "../pageActions";
import { spaceRestoreDeps } from "../history/restoreDeps";

/**
 * Restores the changes of `range` after saving what is open. The expected revision comes from a
 * fresh read, and the run must still be the page's latest, or the page changed under the review.
 * Null when the open page could not be saved.
 */
export async function restoreAgentRange(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly environmentId: EnvironmentId;
  readonly pageId: SpacePageId;
  readonly run: Pick<SpaceAgentRun, "key">;
  readonly range: {
    readonly revision: number;
    readonly throughRevision: number;
    readonly blockIds?: readonly SpaceBlockId[];
  };
}): Promise<{
  readonly result: SpacePageRestoreRevisionResult;
  readonly expectedRevision: number;
} | null> {
  const { registry, environmentId, pageId } = input;
  if (!(await saveOpenDocument(registry, environmentId, pageId))) return null;
  const fresh = await executeAtomQuery(
    registry,
    spacesEnvironment.pageRevisions({ environmentId, input: { environmentId, pageId } }),
    { refresh: true, reportFailure: false },
  );
  if (fresh._tag !== "Success") throw squashAtomCommandFailure(fresh);
  if (spaceAgentRun(fresh.value)?.key !== input.run.key)
    throw new SpaceCursorStaleError({ revision: fresh.value.revision });
  const expectedRevision = fresh.value.revision;
  const result = await restoreSpacePageRevision(
    { environmentId, pageId, expectedRevision, ...input.range },
    spaceRestoreDeps(registry, environmentId),
  );
  return { result, expectedRevision };
}
