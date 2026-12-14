import type { EnvironmentId } from "@t3tools/contracts";
import { useState } from "react";

import {
  useAssetUrlRefresh,
  useAssetUrlState,
  useShownImageAssetUrlState,
  type AssetUrlState,
} from "~/assets/assetUrls";
import { resourceOf } from "./files";
import type { Artifact } from "./kinds";

/**
 * The address of a picture. It stays while the server is away, and when it has run out, such as
 * after the computer slept, one new address is asked for before the picture counts as unreadable.
 */
export function usePictureUrl(
  environmentId: EnvironmentId,
  artifact: Artifact,
): { readonly state: AssetUrlState; readonly onError: () => void } {
  const resource = resourceOf(artifact);
  const state = useShownImageAssetUrlState(
    environmentId,
    resource,
    useAssetUrlState(environmentId, resource),
  );
  const refresh = useAssetUrlRefresh(environmentId, resource);
  const [broken, setBroken] = useState<string | null>(null);
  // The address that came after an error: when that one fails too, the picture can't be read.
  const [second, setSecond] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const url = state._tag === "Success" ? state.url : null;
  return {
    state: url !== null && url === broken ? { _tag: asking ? "Loading" : "Failure" } : state,
    onError: () => {
      setBroken(url);
      if (url === second) return;
      setAsking(true);
      const settle = (next: string | null) => {
        setSecond(next);
        setAsking(false);
      };
      void refresh().then(settle, () => settle(null));
    },
  };
}
