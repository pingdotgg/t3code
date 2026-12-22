import { useAtomValue } from "@effect/atom-react";
import {
  type AssetUrlState as RuntimeAssetUrlState,
  isAssetUrlRefused,
  type OpenAssetUrl,
  retainOpenAssetUrl,
} from "@t3tools/client-runtime/state/assets";
import type { AssetResource, EnvironmentId } from "@t3tools/contracts";
import { useState } from "react";

import { environmentPresentations } from "~/state/presentation";

import { type AssetUrlState, NO_CONNECTION_PHASE_ATOM, useAssetUrlState } from "./assetUrls";

/**
 * {@link useAssetUrlState} for a file open in a viewer: once resolved, the URL stays through a
 * dropped connection, so the open file stays on screen until the host refuses it. The viewer
 * keys on `returns`, which mounts it again when the environment is back.
 */
export function useOpenAssetUrlState(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
  revision?: string | null,
): AssetUrlState & { readonly returns: number } {
  const state = useAssetUrlState(environmentId, resource, revision);
  const connectionPhase = useAtomValue(
    environmentId === null
      ? NO_CONNECTION_PHASE_ATOM
      : environmentPresentations.connectionPhaseAtom(environmentId),
  );
  const [open, setOpen] = useState<OpenAssetUrl<
    Extract<RuntimeAssetUrlState, { readonly _tag: "Success" }>
  > | null>(null);
  const next = retainOpenAssetUrl(
    open,
    JSON.stringify([environmentId, resource]),
    state._tag === "Success" ? withoutWaiting(state) : null,
    isAssetUrlRefused(state, connectionPhase, state.waiting === true),
  );
  if (next !== open) setOpen(next);
  return {
    ...(state._tag === "Success" ? state : (next?.state ?? state)),
    returns: next?.returns ?? 0,
  };
}

function withoutWaiting<S extends AssetUrlState>({ waiting: _, ...state }: S) {
  return state;
}
