import { createNewSessionListeners } from "@t3tools/client-runtime/state/assets";
import type { EnvironmentId } from "@t3tools/contracts";
import { useEffect, useEffectEvent, useRef } from "react";

import { environmentCatalog } from "~/connection/catalog";
import { appAtomRegistry } from "~/rpc/atomRegistry";

const listenForNewSession = createNewSessionListeners((environmentId, onSession) => {
  const sessionGeneration = environmentCatalog.sessionGenerationAtom(environmentId);
  // A listener alone does not compute the atom, so nothing would follow the connection.
  const unmount = appAtomRegistry.mount(sessionGeneration);
  const unsubscribe = appAtomRegistry.subscribe(sessionGeneration, onSession);
  return () => {
    unsubscribe();
    unmount();
  };
});

/**
 * Runs `onSession` each time the environment has connected again, for a page that is still loading
 * (see `createNewSessionListeners`). Call the result with false once the page has finished.
 */
export function useNewSessionWhileLoading(environmentId: EnvironmentId, onSession: () => void) {
  const handleSession = useEffectEvent(onSession);
  const listening = useRef<((isLoading: boolean) => void) | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens to the connection while the page is mounted
  useEffect(() => {
    const setListening = listenForNewSession(environmentId, () => handleSession());
    listening.current = setListening;
    return () => {
      setListening(false);
      listening.current = null;
    };
  }, [environmentId]);
  return (isLoading: boolean) => listening.current?.(isLoading);
}
