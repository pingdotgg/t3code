import {
  createTeamRelayEnvironmentAtoms,
  teamRelayFailure,
} from "@t3tools/client-runtime/state/team-relay";
import {
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { connectionAtomRuntime } from "../../connection/runtime";
import { useEnvironments } from "../../state/environments";

export const teamRelayEnvironment = createTeamRelayEnvironmentAtoms(connectionAtomRuntime);

/**
 * The environment whose server talks to the relay for this phone: the first connected one with
 * a relay URL, as on web. Chat goes through that server's own key.
 */
export function useMessagingEnvironmentId(): EnvironmentId | null {
  const { environments } = useEnvironments();
  return (
    environments.find(
      (environment) =>
        environment.connection.phase === "connected" &&
        (environment.serverConfig?.settings.teamRelayUrl?.trim() ?? "") !== "",
    )?.environmentId ?? null
  );
}

/** The relay's own words for a failed command, or `fallback`. */
export function chatFailure(result: AtomCommandResult<unknown, unknown>, fallback: string) {
  return result._tag === "Failure"
    ? (teamRelayFailure(squashAtomCommandFailure(result)) ?? fallback)
    : null;
}
