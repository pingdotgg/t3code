import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthProvidersManageScope,
  type EnvironmentId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useRef, useState } from "react";

import { m } from "../../../i18n/messages";
import { appAtomRegistry } from "../../../state/atom-registry";
import { useEnvironments } from "../../../state/environments";
import { environmentPresentations } from "../../../state/presentation";
import { serverEnvironment } from "../../../state/server";
import { useEnvironmentScope } from "../../../state/session";
import type { SettingsTarget } from "../settings-environment-filter";

const NO_PROVIDERS: ReadonlyArray<ServerProvider> = [];

/** What the server last reported about its agents. */
export function useServerProviders(environmentId: EnvironmentId) {
  return (
    useAtomValue(environmentPresentations.providersByEnvironmentAtom).get(environmentId) ??
    NO_PROVIDERS
  );
}

/**
 * The server an agent page works on, once it is connected, and whether this session may manage
 * its agents. A page opened from a link or kept across a reconnect may have neither.
 */
export function useAgentServer(environmentId: EnvironmentId) {
  const { environments } = useEnvironments();
  const environment = environments.find(
    (entry): entry is SettingsTarget =>
      entry.environmentId === environmentId &&
      entry.connection.phase === "connected" &&
      entry.serverConfig !== null,
  );
  const canManage = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  return { environment, canManage, providers: useServerProviders(environmentId) };
}

/** The server's saved agents as this app holds them now, for a write made at a tap; null offline. */
export function readSavedAgents(
  environmentId: EnvironmentId,
): ServerSettings["providerInstances"] | null {
  return (
    appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId))?.settings
      .providerInstances ?? null
  );
}

/**
 * One server call at a time for a part of an agent screen: `pending` names the one running, and a
 * failure is kept as text to show beside it. An interrupted call (the screen went away) says nothing.
 */
export function useAgentCommand() {
  const gt = useGT();
  const pendingRef = useRef<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  async function run<A, E>(
    label: string,
    command: () => Promise<AtomCommandResult<A, E>>,
    onSuccess?: (value: A) => void,
  ): Promise<boolean> {
    if (pendingRef.current !== null) return false;
    pendingRef.current = label;
    setPending(label);
    setError(null);
    const result = await command();
    pendingRef.current = null;
    setPending(null);
    if (result._tag === "Success") {
      onSuccess?.(result.value);
      return true;
    }
    if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error
          ? (errorDisplayMessage(failure, m) ?? failure.message)
          : gt`The agent could not be changed. Try again.`,
      );
    }
    return false;
  }
  return { run, pending, error };
}
