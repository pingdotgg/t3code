import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { AsyncResult, Atom } from "effect/reactivity";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { runsAtoms } from "~/rpc/runs";
import { environmentSession } from "~/state/session";

import {
  initiativeDropAvailability,
  type InitiativeDropAvailability,
} from "../../pluginCards/live/dropInitiative.logic";
import { readEnvironmentRuns, useEnvironmentRuns } from "../../pluginCards/live/liveAtoms";

// The permission atom reads false until the session arrives; null keeps "loading" apart from "denied".
const dropPermissionAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): boolean | null => {
    if (AsyncResult.isInitial(get(environmentSession.sessionStateAtom(environmentId)))) return null;
    return get(runsAtoms.dropInitiative.permissionAtom(environmentId));
  }),
);

/** @public */
export function useInitiativeDropAvailability(
  environmentId: EnvironmentId,
): InitiativeDropAvailability {
  const { live } = useEnvironmentRuns(environmentId);
  return initiativeDropAvailability(live, useAtomValue(dropPermissionAtom(environmentId)));
}

/** @public */
export function readInitiativeDropAvailability(
  environmentId: EnvironmentId,
): InitiativeDropAvailability {
  return initiativeDropAvailability(
    readEnvironmentRuns(environmentId).live,
    appAtomRegistry.get(dropPermissionAtom(environmentId)),
  );
}

type DropDisabledReason = Extract<InitiativeDropAvailability, { kind: "disabled" }>["reason"];

/** @public */
export function useInitiativeDropReasonText(): (
  reason: DropDisabledReason,
  environment: string,
) => string {
  const gt = useGT();
  return (reason, environment) => {
    switch (reason) {
      case "dp-missing":
        return gt("Dispatch isn't installed on {environment}", { environment });
      case "dp-incompatible":
        return gt("Update dispatch on {environment} to drop initiatives", { environment });
      case "dp-failed":
        return gt("Couldn't check dispatch on {environment}", { environment });
      case "permission-loading":
        return gt("Checking your permissions");
      case "no-permission":
        return gt("You don't have permission to drop initiatives here");
    }
  };
}
