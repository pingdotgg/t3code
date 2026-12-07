import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  PluginCardError,
  type PluginInitiativeReopenInput,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { createContext } from "react";

import { runsAtoms } from "~/rpc/runs";
import { useAtomCommand } from "~/state/use-atom-command";

import type { BoardLaneCard } from "./boardList.logic";

export type ReopenInitiativeTarget = Pick<BoardLaneCard, "environmentId" | "slug" | "title">;

export const ReopenInitiativeRequestContext = createContext<
  ((target: ReopenInitiativeTarget) => void) | null
>(null);

type ReopenSubmitOutcome =
  | { readonly type: "reopened" }
  | { readonly type: "refused"; readonly message: string }
  | { readonly type: "unknown" };

const isPluginCardError = Schema.is(PluginCardError);

export function useReopenInitiative(
  environmentId: EnvironmentId,
): (input: PluginInitiativeReopenInput) => Promise<ReopenSubmitOutcome> {
  const reopenInitiative = useAtomCommand(runsAtoms.reopenInitiative, { reportFailure: false });
  return async (input) => {
    const result = await reopenInitiative({ environmentId, input });
    if (result._tag === "Success") return { type: "reopened" };
    if (isAtomCommandInterrupted(result)) return { type: "unknown" };
    const error = squashAtomCommandFailure(result);
    if (!isPluginCardError(error) || error.reason === "reopen-outcome-unknown") {
      return { type: "unknown" };
    }
    return {
      type: "refused",
      message: error.reason === "reopen-refused" && error.detail ? error.detail : error.message,
    };
  };
}
