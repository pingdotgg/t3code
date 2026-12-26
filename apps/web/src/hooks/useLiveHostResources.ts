import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_SYSTEM_MONITOR_REFRESH_SECONDS } from "@t3tools/contracts/settings";
import { useSyncExternalStore } from "react";

import { isPageInView, subscribePageInView } from "../lib/documentActivity";
import { useOwnerWindow } from "../lib/ownerWindow";
import { useEnvironment } from "../state/environments";
import { useEnvironmentQuery } from "../state/query";
import { serverEnvironment } from "../state/server";

const readServerPageInView = () => true;

export function useSystemMonitorRefreshSeconds(environmentId: EnvironmentId | null): number {
  const env = useEnvironment(environmentId);
  return (
    env?.serverConfig?.settings.systemMonitorRefreshSeconds ??
    DEFAULT_SYSTEM_MONITOR_REFRESH_SECONDS
  );
}

export function useLiveHostResources(environmentId: EnvironmentId, active = true) {
  const view = useOwnerWindow();
  const refreshSeconds = useSystemMonitorRefreshSeconds(environmentId);
  const inView = useSyncExternalStore(
    (listener) => subscribePageInView(listener, view),
    () => isPageInView(view),
    readServerPageInView,
  );
  return useEnvironmentQuery(
    active && inView
      ? serverEnvironment.liveHostResources({
          environmentId,
          input: {
            includeGpu: true,
            live: true,
            refreshIntervalMs: refreshSeconds * 1000,
          },
        })
      : null,
  );
}

export function useLiveSystemMonitor(environmentId: EnvironmentId, active = true) {
  const view = useOwnerWindow();
  const refreshSeconds = useSystemMonitorRefreshSeconds(environmentId);
  const inView = useSyncExternalStore(
    (listener) => subscribePageInView(listener, view),
    () => isPageInView(view),
    readServerPageInView,
  );
  return useEnvironmentQuery(
    active && inView
      ? serverEnvironment.liveSystemMonitor({
          environmentId,
          input: {
            includeGpu: true,
            detailed: true,
            refreshIntervalMs: refreshSeconds * 1000,
          },
        })
      : null,
  );
}
