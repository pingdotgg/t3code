import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { teamRelayFailure } from "@t3tools/client-runtime/state/team-relay";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { TeamRelayChatAction } from "@t3tools/contracts/teamRelayChat";
import { useGT } from "gt-react";
import { useState } from "react";

import { teamRelayEnvironment } from "~/state/teamRelay";
import { useAtomCommand } from "~/state/use-atom-command";

/** One chat action at a time per caller, with the relay's own words when it refuses. */
export function useTeamRelayChatAction(environmentId: EnvironmentId) {
  const gt = useGT();
  const run = useAtomCommand(teamRelayEnvironment.chatAction, {
    label: "Messaging",
    reportFailure: false,
  });
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const act = async (input: TeamRelayChatAction) => {
    setBusy(true);
    setFailure(null);
    const result = await run({ environmentId, input });
    setBusy(false);
    if (result._tag === "Success") return result.value;
    setFailure(teamRelayFailure(squashAtomCommandFailure(result)) ?? gt`The request failed.`);
    return null;
  };
  return { act, failure, busy, setFailure };
}
