import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  PluginCardError,
  type PluginInitiativeCloseInput,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { runsAtoms } from "~/rpc/runs";
import { useAtomCommand } from "~/state/use-atom-command";

import type { CloseSubmitOutcome } from "./closeInitiative.logic";

const isPluginCardError = Schema.is(PluginCardError);

/**
 * Closes an initiative on its environment. Only a PluginCardError proves the server did nothing;
 * a lost connection, a timeout or any other failure may have closed it, so its outcome is unknown.
 */
export function useCloseInitiative(
  environmentId: EnvironmentId,
): (input: PluginInitiativeCloseInput) => Promise<CloseSubmitOutcome> {
  const closeInitiative = useAtomCommand(runsAtoms.closeInitiative, { reportFailure: false });
  return async (input) => {
    const result = await closeInitiative({ environmentId, input });
    if (result._tag === "Success") return { type: "closed", result: result.value };
    if (isAtomCommandInterrupted(result)) return { type: "unknown" };
    const error = squashAtomCommandFailure(result);
    return isPluginCardError(error) ? { type: "error", error } : { type: "unknown" };
  };
}
