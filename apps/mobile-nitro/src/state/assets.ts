import { useAtomValue } from "@effect/atom-react";
import {
  type AssetUrlState,
  assetUrlStateFromResult,
  createAssetEnvironmentAtoms,
  createProjectFaviconUrlAtomFamily,
  makeLoadedAssetUrlMemory,
} from "@t3tools/client-runtime/state/assets";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import type { AssetResource, EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { appAtomRegistry } from "./registry.ts";
import { environmentSession } from "./server.ts";

export type { AssetUrlState };

const IDLE_RESULT_ATOM = Atom.make(AsyncResult.initial());
const NONE_CONNECTION_ATOM = Atom.make(Option.none<{ readonly httpBaseUrl: string }>());

/** Signed URLs for a host's files and message attachments, as apps/mobile mints them. */
export const assetEnvironment = createAssetEnvironmentAtoms(connectionAtomRuntime);

/** A project's favicon URL, shared by every row that shows the project. */
export const projectFaviconUrlAtom = createProjectFaviconUrlAtomFamily({
  createUrl: assetEnvironment.createUrl,
  preparedConnection: environmentSession.preparedConnectionValueAtom,
});

const retainLoadedAssetUrl = makeLoadedAssetUrlMemory();

/** A signed URL for `resource` on the environment, with what the server knows of the file. */
export function useAssetUrlState(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
): AssetUrlState {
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
  return retainLoadedAssetUrl(
    environmentId === null || resource === null ? null : JSON.stringify([environmentId, resource]),
    assetUrlStateFromResult(
      result as Parameters<typeof assetUrlStateFromResult>[0],
      connection._tag === "Some" ? connection.value.httpBaseUrl : null,
    ),
    connection._tag === "None",
  );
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
