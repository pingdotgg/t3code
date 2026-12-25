import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import {
  executeAtomQuery,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t2code/client-runtime/state/runtime";
import type { SpacePageRestoreRevisionInput } from "@t2code/contracts/spaces";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { randomUUID } from "~/lib/utils";
import { spacesEnvironment } from "~/state/spaces";

/** What `restoreSpacePageRevision` needs to read the page's admission and send the restore. */
export function spaceRestoreDeps(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
) {
  return {
    newId: randomUUID,
    getPage: async (input: Parameters<typeof spacesEnvironment.page>[0]["input"]) => {
      const read = await executeAtomQuery(
        registry,
        spacesEnvironment.page({ environmentId, input }),
        { refresh: true, reportFailure: false },
      );
      if (read._tag !== "Success") throw squashAtomCommandFailure(read);
      return read.value;
    },
    restore: async (input: SpacePageRestoreRevisionInput) => {
      const saved = await runAtomCommand(
        registry,
        spacesEnvironment.restorePageRevision,
        { environmentId, input },
        { reportFailure: false },
      );
      if (saved._tag !== "Success") throw squashAtomCommandFailure(saved);
      return saved.value;
    },
  };
}
