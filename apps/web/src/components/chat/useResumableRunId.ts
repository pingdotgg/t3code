import type { ThreadRuntimeSummary } from "@t3tools/client-runtime/state/shell";
import { deriveResumableRunId } from "@t3tools/client-runtime/state/thread-execution";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { useThreadStructureValue } from "../../state/entities";

/** Its own hook, so the selector keeps its identity until the pick or the error class changes. */
export function useResumableRunId(
  ref: ScopedThreadRef | null,
  lastErrorClass: ThreadRuntimeSummary["lastErrorClass"] | undefined,
  pickedModel: ModelSelection | null,
) {
  return useThreadStructureValue(ref, (structure) =>
    structure === null
      ? null
      : deriveResumableRunId(
          structure,
          lastErrorClass === undefined ? null : { lastErrorClass },
          pickedModel,
        ),
  );
}
