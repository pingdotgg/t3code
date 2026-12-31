import { useMessages } from "gt-react";
import { useAtomValue } from "@effect/atom-react";
import {
  type AssetUrlState as RuntimeAssetUrlState,
  assetUrlStateFromResult,
  blockedAssetUrlState,
  EMPTY_ASSET_URL_ATOM,
  isAssetUrlRefused,
  makeRevisionedAssetUrlFamily,
  resolveAssetUrl,
  retainShownAssetUrl,
  type ShownAssetUrl,
} from "@t3tools/client-runtime/state/assets";
import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { AssetResource } from "@t3tools/contracts/assets";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import { useState } from "react";

import { assetEnvironment } from "~/state/assets";
import { useFilesystemReadAccess } from "~/state/filesystem";
import { environmentPresentations } from "~/state/presentation";
import { usePreparedConnection } from "~/state/session";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";

export { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";

export type AssetUrlState = RuntimeAssetUrlState & { readonly waiting?: boolean };

const revisionedAssetUrl = makeRevisionedAssetUrlFamily(assetEnvironment.createUrl);

/**
 * Pass `revision` for a workspace file whose bytes can change under the same
 * path; each new revision gets a freshly minted URL.
 */
export function useAssetUrlState(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
  revision?: string | null,
): AssetUrlState {
  const blocked = blockedAssetUrlState(
    resource,
    useFilesystemReadAccess(environmentId, useMessages()),
  );
  const preparedConnection = usePreparedConnection(environmentId);
  const result = useAtomValue(
    blocked !== null || environmentId === null || resource === null
      ? EMPTY_ASSET_URL_ATOM
      : revision === undefined
        ? assetEnvironment.createUrl({ environmentId, input: { resource } })
        : revisionedAssetUrl({ environmentId, input: { resource }, revision }),
  );
  if (blocked !== null) return blocked;
  return {
    ...assetUrlStateFromResult(
      result,
      preparedConnection._tag === "Some" ? preparedConnection.value.httpBaseUrl : null,
    ),
    ...(result.waiting ? { waiting: true } : {}),
  };
}

const NO_CONNECTION_PHASE_ATOM = Atom.make<EnvironmentConnectionPhase | undefined>(undefined);

/**
 * `state` for an image shown in place: once resolved, the URL stays through a dropped
 * connection, so the loaded image stays on screen until the host refuses it.
 */
export function useShownImageAssetUrlState(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
  state: AssetUrlState,
): AssetUrlState {
  const connectionPhase = useAtomValue(
    environmentId === null || state._tag !== "Failure"
      ? NO_CONNECTION_PHASE_ATOM
      : environmentPresentations.connectionPhaseAtom(environmentId),
  );
  const key = JSON.stringify([environmentId, resource]);
  const [shown, setShown] = useState<ShownAssetUrl | null>(null);
  const next = retainShownAssetUrl(
    shown,
    key,
    state,
    isAssetUrlRefused(state, connectionPhase, state.waiting === true),
  );
  if (next !== shown) setShown(next);
  return state._tag === "Success" ? state : (next?.state ?? state);
}

export function useAssetUrlRefresh(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
): () => Promise<string | null> {
  const connection = usePreparedConnection(environmentId);
  const httpBaseUrl = connection._tag === "Some" ? connection.value.httpBaseUrl : null;
  const refresh = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
    refresh: true,
  });
  return async () => {
    if (environmentId === null || resource === null || httpBaseUrl === null) return null;
    const result = await refresh({ environmentId, input: { resource } });
    if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    return resolveAssetUrl(httpBaseUrl, result.value.relativeUrl);
  };
}

const NO_SHOWN_ASSET_URLS: ReadonlyMap<string, ShownAssetUrl> = new Map();

/** URLs of images shown in place, kept as in {@link useShownImageAssetUrlState}. */
export function useAssetUrls(
  environmentId: EnvironmentId,
  resources: ReadonlyArray<AssetResource>,
): ReadonlyArray<string | null> {
  const preparedConnection = usePreparedConnection(environmentId);
  const httpBaseUrl =
    preparedConnection._tag === "Some" ? preparedConnection.value.httpBaseUrl : null;
  const fileAccess = useFilesystemReadAccess(environmentId);
  const allowedResources = resources.filter(
    (resource) => blockedAssetUrlState(resource, fileAccess) === null,
  );
  const results = useAtomValue(
    assetEnvironment.createUrls({
      environmentId,
      resources: allowedResources,
    }),
  );
  const states: Array<AssetUrlState> = [];
  let resultIndex = 0;
  for (const resource of resources) {
    const blocked = blockedAssetUrlState(resource, fileAccess);
    if (blocked !== null) {
      states.push(blocked);
      continue;
    }
    const result = results[resultIndex];
    resultIndex += 1;
    states.push(
      result === undefined
        ? { _tag: "Loading" }
        : { ...assetUrlStateFromResult(result, httpBaseUrl), waiting: result.waiting },
    );
  }
  const connectionPhase = useAtomValue(
    states.some((state) => state._tag === "Failure")
      ? environmentPresentations.connectionPhaseAtom(environmentId)
      : NO_CONNECTION_PHASE_ATOM,
  );
  const [shown, setShown] = useState(NO_SHOWN_ASSET_URLS);
  const next = new Map<string, ShownAssetUrl>();
  const urls: Array<string | null> = [];
  let changed = false;
  for (const [index, state] of states.entries()) {
    const key = JSON.stringify([environmentId, resources[index]]);
    const previous = shown.get(key) ?? null;
    const kept = retainShownAssetUrl(
      previous,
      key,
      state,
      isAssetUrlRefused(state, connectionPhase, state.waiting === true),
    );
    if (kept !== null) next.set(key, kept);
    if (kept !== previous) changed = true;
    urls.push(kept?.state.url ?? null);
  }
  if (changed || next.size !== shown.size) setShown(next);
  return urls;
}
