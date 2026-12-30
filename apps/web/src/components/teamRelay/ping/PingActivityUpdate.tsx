import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { teamRelayFailure } from "@t3tools/client-runtime/state/team-relay";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PingStateUpdate } from "@t3tools/contracts/pingState";
import { TeamRelayError } from "@t3tools/contracts/teamRelay";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { teamRelayEnvironment } from "~/state/teamRelay";
import { useAtomCommand } from "~/state/use-atom-command";
import { toastManager } from "../../ui/toast";

const isRelayError = Schema.is(TeamRelayError);

export function useInboxUpdate(environmentId: EnvironmentId) {
  const gt = useGT();
  const update = useAtomCommand(teamRelayEnvironment.updatePingState, { reportFailure: false });
  return async (input: PingStateUpdate, retryConflict = false) => {
    const result = await update({ environmentId, input });
    if (result._tag !== "Failure") return "saved" as const;
    const error = squashAtomCommandFailure(result);
    if (retryConflict && isRelayError(error) && error.reason === "conflict")
      return "conflict" as const;
    toastManager.add({ type: "error", title: teamRelayFailure(error) ?? gt`The request failed.` });
    return "failed" as const;
  };
}
