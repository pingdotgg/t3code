import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  LabServantAction,
  LabServantActionResult,
  LabServantQuery,
  LabServantQueryResult,
} from "@t3tools/contracts";

import { useAtomCommand } from "../../../state/use-atom-command";
import { labservantAct, labservantRead } from "../labservantState";

/** LabServant actions for one server; failures are reported as toasts, success returns the result. */
export function useLabServantAct(environmentId: EnvironmentId) {
  const canAct = useAtomValue(labservantAct.permissionAtom(environmentId));
  const run = useAtomCommand(labservantAct, { reportFailure: true });
  const act = async (action: LabServantAction): Promise<LabServantActionResult | null> => {
    const result = await run({ environmentId, input: action });
    return result._tag === "Success" ? result.value : null;
  };
  return { canAct, act };
}

/** LabServant reads; `quiet` leaves failures to the caller, as background polling does. */
export function useLabServantRead(environmentId: EnvironmentId, quiet = false) {
  const canRead = useAtomValue(labservantRead.permissionAtom(environmentId));
  const run = useAtomCommand(labservantRead, { reportFailure: !quiet });
  const read = async <Tag extends LabServantQuery["_tag"]>(
    query: Extract<LabServantQuery, { readonly _tag: Tag }>,
  ): Promise<Extract<LabServantQueryResult, { readonly _tag: Tag }> | null> => {
    const result = await run({ environmentId, input: query });
    if (result._tag !== "Success" || result.value._tag !== query._tag) return null;
    return result.value as Extract<LabServantQueryResult, { readonly _tag: Tag }>;
  };
  return { canRead, read };
}
