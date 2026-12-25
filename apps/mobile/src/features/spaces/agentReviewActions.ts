import {
  restoreSpacePageRevision,
  spaceAgentRun,
  type SpaceAgentRun,
} from "@t2code/client-runtime/spaces";
import {
  executeAtomQuery,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t2code/client-runtime/state/runtime";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import {
  SpaceCursorStaleError,
  type SpaceBlockId,
  type SpacePageId,
  type SpacePageRestoreRevisionResult,
} from "@t2code/contracts/spaces";

import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { spacesEnvironment } from "../../state/spaces";

/**
 * Saves a restore against the page's newest revision, read fresh so a save that landed after the
 * sheet loaded is not mistaken for a conflict. The run must still be the page's latest, or the
 * page changed under the review.
 */
export async function restoreForReview(
  target: {
    readonly environmentId: EnvironmentId;
    readonly pageId: SpacePageId;
    readonly run: Pick<SpaceAgentRun, "key">;
  },
  keys: {
    readonly revision: number;
    readonly throughRevision: number;
    readonly blockIds?: readonly SpaceBlockId[];
  },
): Promise<{ readonly result: SpacePageRestoreRevisionResult; readonly expectedRevision: number }> {
  const { environmentId, pageId } = target;
  const fresh = await executeAtomQuery(
    appAtomRegistry,
    spacesEnvironment.pageRevisions({ environmentId, input: { environmentId, pageId } }),
    { refresh: true, reportFailure: false },
  );
  if (fresh._tag !== "Success") throw squashAtomCommandFailure(fresh);
  if (spaceAgentRun(fresh.value)?.key !== target.run.key)
    throw new SpaceCursorStaleError({ revision: fresh.value.revision });
  const expectedRevision = fresh.value.revision;
  const result = await restoreSpacePageRevision(
    { environmentId, pageId, ...keys, expectedRevision },
    {
      newId: uuidv4,
      getPage: async (input) => {
        const read = await executeAtomQuery(
          appAtomRegistry,
          spacesEnvironment.page({ environmentId, input }),
          { refresh: true, reportFailure: false },
        );
        if (read._tag !== "Success") throw squashAtomCommandFailure(read);
        return read.value;
      },
      restore: async (input) => {
        const saved = await runAtomCommand(
          appAtomRegistry,
          spacesEnvironment.restorePageRevision,
          { environmentId, input },
          { reportFailure: false },
        );
        if (saved._tag !== "Success") throw squashAtomCommandFailure(saved);
        return saved.value;
      },
    },
  );
  return { result, expectedRevision };
}
