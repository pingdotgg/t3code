import { useAtomValue } from "@effect/atom-react";
import { environmentIdsKey } from "@t3tools/client-runtime/state/usage";

import { environmentPresentations } from "../state/presentation";
import { serverEnvironment } from "../state/server";
import { useAtomCommand } from "../state/use-atom-command";
import { useLiveRefresh } from "./useLiveRefresh";

/** Rereads every provider's quota when one comes on screen, then every 5 minutes while in use. */
export function useQuotaRefresh(): void {
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const connected = Array.from(presentations).flatMap(
    ([environmentId, { connection, serverConfig }]) =>
      connection.phase === "connected" && serverConfig !== null ? [environmentId] : [],
  );
  useLiveRefresh(
    () => {
      for (const environmentId of connected) {
        void refreshProviders({ environmentId, input: { limitsOnly: true } });
      }
    },
    {
      enabled: connected.length > 0,
      // Shared by every quota on screen, so they read once; a newly connected server reads at once.
      key: `quota:${environmentIdsKey(connected)}`,
      refreshOnShow: true,
    },
  );
}
