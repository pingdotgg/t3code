import { useAtomValue } from "@effect/atom-react";
import { createPreviewEnvironmentAtoms } from "@t3tools/client-runtime/state/preview";
import type { EnvironmentId } from "@t3tools/contracts";

import { connectionAtomRuntime } from "../connection/runtime";

export const previewEnvironment = createPreviewEnvironmentAtoms(connectionAtomRuntime);

/** The browsers paired with an environment that are connected now, and the threads using them. */
export function useExternalBrowserSnapshot(environmentId: EnvironmentId | null) {
  return useAtomValue(previewEnvironment.externalBrowserSnapshot(environmentId));
}
