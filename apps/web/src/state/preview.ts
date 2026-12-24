import { useAtomValue } from "@effect/atom-react";
import { createPreviewEnvironmentAtoms } from "@t3tools/client-runtime/state/preview";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentAtomList, environmentIdsKey } from "./environmentAtomList";

export const previewEnvironment = createPreviewEnvironmentAtoms(connectionAtomRuntime);

/** The browsers paired with an environment that are connected now, and the threads using them. */
export function useExternalBrowserSnapshot(environmentId: EnvironmentId | null) {
  return useAtomValue(previewEnvironment.externalBrowserSnapshot(environmentId));
}

const externalBrowserSnapshotsAtom = environmentAtomList(
  "web-external-browser-snapshots",
  previewEnvironment.externalBrowserSnapshot,
);

/** Each environment's connected browsers, in the order of the ids. */
export function useExternalBrowserSnapshots(environmentIds: ReadonlyArray<EnvironmentId>) {
  return useAtomValue(externalBrowserSnapshotsAtom(environmentIdsKey(environmentIds)));
}
