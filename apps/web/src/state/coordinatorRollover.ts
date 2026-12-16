import { createCoordinatorRolloverAtoms } from "@t3tools/client-runtime/state/coordinator-rollover";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useMessages } from "gt-react";

import { connectionAtomRuntime } from "../connection/runtime";
import { useEnvironmentQuery } from "./query";

export const coordinatorRolloverEnvironment = createCoordinatorRolloverAtoms(connectionAtomRuntime);

export function useCoordinatorRolloverStatus(
  target: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId } | null,
) {
  const resolve = useMessages();
  const atom =
    target === null
      ? null
      : coordinatorRolloverEnvironment.getStatus({
          environmentId: target.environmentId,
          input: { threadId: target.threadId },
        });
  return useEnvironmentQuery(atom, resolve);
}
