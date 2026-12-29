import type { AssetUrlState } from "@t3tools/client-runtime/state/assets";
import type { AssetResource } from "@t3tools/contracts/assets";

export interface StoredImageCopy {
  readonly url: string;
  readonly dispose: () => void;
}

/**
 * Connects one iOS native image-viewer page to its asset URL stream and offline stored-image
 * fallback, ensuring a late or failed local copy cannot overwrite or blank out a live URL.
 */
export function bindImagePreviewItem(input: {
  readonly resource: AssetResource;
  readonly isActive: () => boolean;
  readonly watch: (onChange: (state: AssetUrlState) => void) => () => void;
  readonly storedUse: (state: AssetUrlState) => "look-up" | "keep" | "none";
  readonly copyStored: () => Promise<StoredImageCopy | null>;
  readonly update: (url: string) => void;
  readonly now?: () => number;
}): () => void {
  const { resource, isActive, watch, storedUse, copyStored, update, now = Date.now } = input;
  let fallbackState: "idle" | "loading" | "delivered" | "missing" | "settled" = "idle";
  let latestState: AssetUrlState = { _tag: "Loading" };
  let disposeCopy: (() => void) | undefined;
  let stopped = false;

  const stopWatch = watch((state) => {
    if (stopped || !isActive()) return;
    // A cached URL can outlive its signature; the refresh after mount brings a live one.
    if (state._tag === "Success") {
      if (state.expiresAt <= now()) return;
      latestState = state;
      fallbackState = "settled";
      storedUse(state);
      update(state.url);
      return;
    }
    latestState = state;
    if (resource._tag === "attachment") {
      const use = storedUse(state);
      if (use === "none") {
        if (fallbackState === "loading") fallbackState = "settled";
      } else if (use === "look-up" && fallbackState === "idle") {
        fallbackState = "loading";
        void copyStored().then((copy) => {
          if (stopped || !isActive() || fallbackState !== "loading") {
            copy?.dispose();
            return;
          }
          if (copy === null) {
            fallbackState = "missing";
            if (latestState._tag === "Failure") update("");
            return;
          }
          fallbackState = "delivered";
          disposeCopy = copy.dispose;
          update(copy.url);
        });
        return;
      } else if (use === "keep" || fallbackState === "loading" || fallbackState === "delivered") {
        return;
      }
    }
    if (state._tag === "Failure") update("");
  });

  return () => {
    stopped = true;
    stopWatch();
    disposeCopy?.();
    disposeCopy = undefined;
  };
}
