import { createStoredImageRefusals } from "@t3tools/client-runtime/state/assets";

import { imageStore } from "../connection/cache.ts";
import { clearWhenEnvironmentRemoved } from "../connection/environmentOwnedData.ts";

type RefusalListener = (key: string) => void;

const refusalListeners = new Set<RefusalListener>();

export const storedAttachmentImageRefusals = createStoredImageRefusals({
  onRefuse: (environmentId, key) => {
    for (const listener of refusalListeners) {
      listener(key);
    }
    void imageStore.remove(environmentId, key);
  },
});

clearWhenEnvironmentRemoved((environmentId) => {
  storedAttachmentImageRefusals.clearEnvironment(environmentId);
});

export function onStoredAttachmentImageRefused(listener: RefusalListener): () => void {
  refusalListeners.add(listener);
  return () => {
    refusalListeners.delete(listener);
  };
}
