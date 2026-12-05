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
} from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useRef, useState } from "react";

import { m } from "../../../i18n/messages";
import { useEnvironments } from "../../../state/environments";
import { environmentPresentations } from "../../../state/presentation";
import { useEnvironmentScope } from "../../../state/session";
import type { SettingsTarget } from "../settings-environment-filter";

const NO_PROVIDERS: ReadonlyArray<ServerProvider> = [];

/**
 * The server a keys screen works on, once it is connected; whether this session may change its
 * agents and secret providers (both need providers:manage); and the agents it last reported.
 */
export function useKeysServer(environmentId: EnvironmentId) {
  const { environments } = useEnvironments();
  const environment = environments.find(
    (entry): entry is SettingsTarget =>
      entry.environmentId === environmentId &&
      entry.connection.phase === "connected" &&
      entry.serverConfig !== null,
  );
  const canManage = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const providers =
    useAtomValue(environmentPresentations.providersByEnvironmentAtom).get(environmentId) ??
    NO_PROVIDERS;
  return { environment, canManage, providers };
}

/**
 * One settings write at a time for a keys screen: `pending` names the one running, and a failure
 * is kept as text to show. An interrupted write (the screen went away) says nothing.
 */
export function useKeysCommand() {
  const gt = useGT();
  const pendingRef = useRef<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  async function run<A, E>(
    label: string,
    command: () => Promise<AtomCommandResult<A, E>>,
  ): Promise<boolean> {
    if (pendingRef.current !== null) return false;
    pendingRef.current = label;
    setPending(label);
    setError(null);
    const result = await command();
    pendingRef.current = null;
    setPending(null);
    if (result._tag === "Success") return true;
    if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error
          ? (errorDisplayMessage(failure, m) ?? failure.message)
          : gt`The settings could not be saved. Try again.`,
      );
    }
    return false;
  }
  return { run, pending, error };
}
