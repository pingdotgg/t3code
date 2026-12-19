import { useAtomValue } from "@effect/atom-react";
import {
  type AssetUrlState,
  assetUrlStateFromResult,
  createAssetEnvironmentAtoms,
  createProjectFaviconUrlAtomFamily,
  isAssetUrlRefused,
  retainShownAssetUrl,
  type ShownAssetUrl,
} from "@t3tools/client-runtime/state/assets";
import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import type { AssetResource, EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { useState } from "react";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { environmentPresentations } from "./environments.ts";
import { appAtomRegistry } from "./registry.ts";
import { environmentSession } from "./server.ts";

export type { AssetUrlState };

const IDLE_RESULT_ATOM = Atom.make(AsyncResult.initial());
const NO_CONNECTION_PHASE_ATOM = Atom.make<EnvironmentConnectionPhase | undefined>(undefined);
const NONE_CONNECTION_ATOM = Atom.make(Option.none<{ readonly httpBaseUrl: string }>());

/** Signed URLs for a host's files and message attachments, as apps/mobile mints them. */
export const assetEnvironment = createAssetEnvironmentAtoms(connectionAtomRuntime);

// Apart from the URLs on screen: re-signing one of those would reload the media it shows.
const downloadAssetEnvironment = createAssetEnvironmentAtoms(connectionAtomRuntime);

/** A project's favicon URL, shared by every row that shows the project. */
export const projectFaviconUrlAtom = createProjectFaviconUrlAtomFamily({
  runtime: connectionAtomRuntime,
});

function useAssetUrlQuery(environmentId: EnvironmentId | null, resource: AssetResource | null) {
  const result = useAtomValue(
    environmentId !== null && resource !== null
      ? assetEnvironment.createUrl({ environmentId, input: { resource } })
      : IDLE_RESULT_ATOM,
  );
  const connection = useAtomValue(
    environmentId !== null
      ? environmentSession.preparedConnectionValueAtom(environmentId)
      : NONE_CONNECTION_ATOM,
  );
  return {
    state: assetUrlStateFromResult(
      result as Parameters<typeof assetUrlStateFromResult>[0],
      connection._tag === "Some" ? connection.value.httpBaseUrl : null,
    ),
    waiting: result.waiting,
  };
}

/** A signed URL for `resource` on the environment, with what the server knows of the file. */
export function useAssetUrlState(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
): AssetUrlState {
  return useAssetUrlQuery(environmentId, resource).state;
}

/**
 * {@link useAssetUrlState} for an image shown in place: once resolved, the URL stays through a
 * dropped connection, so the loaded image stays on screen until the host refuses it.
 */
export function useImageAssetUrlState(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
): AssetUrlState {
  const { state, waiting } = useAssetUrlQuery(environmentId, resource);
  const connectionPhase = useAtomValue(
    environmentId !== null
      ? environmentPresentations.connectionPhaseAtom(environmentId)
      : NO_CONNECTION_PHASE_ATOM,
  );
  const key = JSON.stringify([environmentId, resource]);
  const [shown, setShown] = useState<ShownAssetUrl | null>(null);
  const next = retainShownAssetUrl(
    shown,
    key,
    state,
    isAssetUrlRefused(state, connectionPhase, waiting),
  );
  if (next !== shown) setShown(next);
  return state._tag === "Success" ? state : (next?.state ?? state);
}

/**
 * `useAssetUrlState` outside React: `onChange` gets each state until the returned stop runs, so a
 * URL refused while offline arrives once the host reconnects.
 */
export function watchAssetUrlState(
  environmentId: EnvironmentId,
  resource: AssetResource,
  onChange: (state: AssetUrlState) => void,
): () => void {
  const atom = assetEnvironment.createUrl({ environmentId, input: { resource } });
  const connectionAtom = environmentSession.preparedConnectionValueAtom(environmentId);
  const emit = () => {
    const connection = appAtomRegistry.get(connectionAtom);
    onChange(
      assetUrlStateFromResult(
        appAtomRegistry.get(atom) as Parameters<typeof assetUrlStateFromResult>[0],
        connection._tag === "Some" ? connection.value.httpBaseUrl : null,
      ),
    );
  };
  const stopUrl = appAtomRegistry.subscribe(atom, emit);
  const stopConnection = appAtomRegistry.subscribe(connectionAtom, emit, { immediate: true });
  return () => {
    stopUrl();
    stopConnection();
  };
}

/** A signed URL for `resource` on the environment, or null while it is minted or refused. */
export function useAssetUrl(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
): string | null {
  const state = useAssetUrlState(environmentId, resource);
  return state._tag === "Success" ? state.url : null;
}

/** Mints `resource`'s URL again, as apps/mobile's refreshAssetUrl; null when it cannot. */
export async function refreshAssetUrl(
  environmentId: EnvironmentId,
  resource: AssetResource,
): Promise<string | null> {
  const connectionAtom = environmentSession.preparedConnectionValueAtom(environmentId);
  if (appAtomRegistry.get(connectionAtom)._tag === "None") return null;
  const atom = assetEnvironment.createUrl({ environmentId, input: { resource } });
  const result = await executeAtomQuery(appAtomRegistry, atom, {
    label: atom.label?.[0] ?? "asset url",
    refresh: true,
    reportFailure: false,
  });
  if (result._tag === "Failure") return null;
  const connection = appAtomRegistry.get(connectionAtom);
  if (connection._tag === "None") return null;
  const state = assetUrlStateFromResult(result, connection.value.httpBaseUrl);
  return state._tag === "Success" ? state.url : null;
}

/**
 * Asks the host to authorize a download of `resource` now. Resolves its signed URL with the
 * server's file revision, or null when it cannot. The URL on screen is left as it is.
 */
export async function authorizeAssetDownload(
  environmentId: EnvironmentId,
  resource: AssetResource,
) {
  const connectionAtom = environmentSession.preparedConnectionValueAtom(environmentId);
  if (appAtomRegistry.get(connectionAtom)._tag === "None") return null;
  const atom = downloadAssetEnvironment.createUrl({ environmentId, input: { resource } });
  const result = await executeAtomQuery(appAtomRegistry, atom, {
    label: atom.label?.[0] ?? "asset url",
    refresh: true,
    reportFailure: false,
  });
  if (result._tag === "Failure") return null;
  const connection = appAtomRegistry.get(connectionAtom);
  if (connection._tag === "None") return null;
  const state = assetUrlStateFromResult(result, connection.value.httpBaseUrl);
  return state._tag === "Success" ? state : null;
}
