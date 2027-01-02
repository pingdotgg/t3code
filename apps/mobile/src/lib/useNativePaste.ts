import type { PasteEventPayload } from "expo-paste-input";
import { useCallback, useLayoutEffect, useRef } from "react";

/**
 * A paste Android is still staging off the UI thread. It is reported when the paste is accepted so
 * it stays with the draft and selection it was made in; `uris` is empty when staging failed.
 */
export interface StagedImagePaste {
  readonly count: number;
  readonly uris: Promise<ReadonlyArray<string>>;
}

export type PastedImages = ReadonlyArray<string> | StagedImagePaste;

export function pastedImageCount(pasted: PastedImages): number {
  return "uris" in pasted ? pasted.count : pasted.length;
}

export function pastedImageUris(pasted: PastedImages): Promise<ReadonlyArray<string>> {
  return "uris" in pasted ? pasted.uris : Promise.resolve(pasted);
}

export function useNativePaste(onImages: (pasted: PastedImages) => void) {
  const staging = useRef<Array<(uris: ReadonlyArray<string>) => void>>([]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- an unmounted native view cannot deliver the images it was staging
  useLayoutEffect(
    () => () => {
      for (const settle of staging.current.splice(0)) settle([]);
    },
    [],
  );
  return useCallback(
    (payload: PasteEventPayload) => {
      if (payload.type === "pending") {
        if (payload.delta > 0) {
          onImages({
            count: payload.delta,
            uris: new Promise((resolve) => staging.current.push(resolve)),
          });
        } else staging.current.shift()?.([]);
      } else if (payload.type === "images" && payload.uris && payload.uris.length > 0) {
        // Android sends a staged paste's images before it closes the paste.
        const settle = staging.current[0];
        if (settle) settle(payload.uris);
        else onImages(payload.uris);
      }
    },
    [onImages],
  );
}
