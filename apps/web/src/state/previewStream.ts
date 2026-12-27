import { useAtomMount, useAtomValue } from "@effect/atom-react";
import type { DeviceHubAccess } from "@t3tools/client-runtime/state/deviceHubAccess";
import { createPreviewStreamAccessAtoms } from "@t3tools/client-runtime/state/previewStreamAccess";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useId } from "react";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentSession } from "./session";

const ACCESS_RETRY_INTERVAL_MS = 10_000;

const {
  accessAtom: previewStreamAccessAtom,
  viewerAccessAtom,
  renewViewerAccess,
  readFreshAccess,
  onReconnect,
} = createPreviewStreamAccessAtoms({
  runtime: connectionAtomRuntime,
  preparedConnectionAtom: environmentSession.preparedConnectionValueAtom,
});

// Only a surface the user is looking at retries a failed lookup.
const retryingPreviewStreamAccessAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const access = previewStreamAccessAtom(environmentId);
    const result = get(access);
    if (AsyncResult.isFailure(result)) {
      const timer = setTimeout(() => get.refresh(access), ACCESS_RETRY_INTERVAL_MS);
      get.addFinalizer(() => clearTimeout(timer));
    }
    return result;
  }),
);

export function usePreviewStreamAccess(environmentId: EnvironmentId): DeviceHubAccess | null {
  const result = useAtomValue(previewStreamAccessAtom(environmentId));
  return AsyncResult.isSuccess(result) ? result.value : null;
}

/** One open stream's own access; `renew` replaces it without touching other streams. */
export function usePreviewViewerAccess(
  environmentId: EnvironmentId,
  options: { readonly retry: boolean },
) {
  const viewer = useId();
  useAtomMount(
    options.retry
      ? retryingPreviewStreamAccessAtom(environmentId)
      : previewStreamAccessAtom(environmentId),
  );
  const result = useAtomValue(viewerAccessAtom(environmentId)(viewer));
  return {
    access: AsyncResult.isSuccess(result) ? result.value : null,
    renew: () => renewViewerAccess(appAtomRegistry, environmentId, viewer),
  };
}

/** New access for one file transfer or picture-in-picture; open streams keep their own. */
export function readFreshPreviewAccess(environmentId: EnvironmentId): Promise<DeviceHubAccess> {
  return readFreshAccess(appAtomRegistry, environmentId);
}

/** Runs `listener` each time the app connects; returns the unsubscribe. */
export function onPreviewStreamReconnect(
  environmentId: EnvironmentId,
  listener: () => void,
): () => void {
  return onReconnect(appAtomRegistry, environmentId, listener);
}
