import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useSyncExternalStore } from "react";

import { isPageInView, subscribePageInView } from "../lib/documentActivity";
import { useOwnerWindow } from "../lib/ownerWindow";
import { useEnvironmentQuery } from "../state/query";
import { serverEnvironment } from "../state/server";

const readServerPageInView = () => true;

export function useLiveHostResources(environmentId: EnvironmentId, active = true) {
  const view = useOwnerWindow();
  const inView = useSyncExternalStore(
    (listener) => subscribePageInView(listener, view),
    () => isPageInView(view),
    readServerPageInView,
  );
  return useEnvironmentQuery(
    active && inView
      ? serverEnvironment.liveHostResources({ environmentId, input: { includeGpu: true } })
      : null,
  );
}
