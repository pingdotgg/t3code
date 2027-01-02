import { useAtomMount, useAtomSubscribe, useAtomValue } from "@effect/atom-react";
import {
  type AssetUrlState,
  assetUrlStateFromResult,
  createAssetEnvironmentAtoms,
  createProjectFaviconUrlAtomFamily,
  isAssetUrlRefused,
  makeRevisionedAssetUrlFamily,
  type OpenAssetUrl,
  retainLoadedAssetUrl,
  retainShownAssetUrl,
  type ShownAssetUrl,
} from "@t3tools/client-runtime/state/assets";
import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import type { AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useState } from "react";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { environmentCatalog, environmentPresentations } from "./environments.ts";
import { appAtomRegistry } from "./registry.ts";
import { environmentSession } from "./server.ts";

export type { AssetUrlState };

const IDLE_RESULT_ATOM = Atom.make(AsyncResult.initial());
const NO_CONNECTION_PHASE_ATOM = Atom.make<EnvironmentConnectionPhase | undefined>(undefined);
const NONE_CONNECTION_ATOM = Atom.make(Option.none<{ readonly httpBaseUrl: string }>());

/** Signed URLs for a host's files and message attachments, as apps/mobile mints them. */
export const assetEnvironment = createAssetEnvironmentAtoms(connectionAtomRuntime);

const revisionedAssetUrl = makeRevisionedAssetUrlFamily(assetEnvironment.createUrl);

/** A project's favicon URL, shared by every row that shows the project. */
export const projectFaviconUrlAtom = createProjectFaviconUrlAtomFamily({
  runtime: connectionAtomRuntime,
});

function useAssetUrlQuery(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
  revision?: string | null,
) {
  const result = useAtomValue(
    environmentId !== null && resource !== null
      ? revision === undefined
        ? assetEnvironment.createUrl({ environmentId, input: { resource } })
        : revisionedAssetUrl({ environmentId, input: { resource }, revision })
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
 * {@link useAssetUrlState} for a file shown in place: once resolved, the URL stays through a
 * dropped connection, so what is on screen stays until the host refuses it. A failure while the
 * environment is away says nothing about the file, so only `refused` means it cannot be had.
 */
export function useShownAssetUrl(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
  revision?: string | null,
): { readonly state: AssetUrlState; readonly refused: boolean } {
  const { state, waiting } = useAssetUrlQuery(environmentId, resource, revision);
  const connectionPhase = useAtomValue(
    environmentId !== null && state._tag === "Failure"
      ? environmentPresentations.connectionPhaseAtom(environmentId)
      : NO_CONNECTION_PHASE_ATOM,
  );
  const key = JSON.stringify([environmentId, resource]);
  const [shown, setShown] = useState<ShownAssetUrl | null>(null);
  const refused = isAssetUrlRefused(state, connectionPhase, waiting);
  const next = retainShownAssetUrl(shown, key, state, refused);
  if (next !== shown) setShown(next);
  return { state: state._tag === "Success" ? state : (next?.state ?? state), refused };
}

/**
 * {@link useShownAssetUrl} for an image, which draws its own failure. Pass `revision` for a host
 * file whose bytes can change under the same path; each new one mints the URL again.
 */
export function useImageAssetUrlState(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
  revision?: string | null,
): AssetUrlState {
  return useShownAssetUrl(environmentId, resource, revision).state;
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

/** {@link useShownAssetUrl}'s URL, or null while it is first minted or once it is refused. */
export function useAssetUrl(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
): string | null {
  const { state } = useShownAssetUrl(environmentId, resource);
  return state._tag === "Success" ? state.url : null;
}

/** The URL of an open file (see `retainLoadedAssetUrl`), and whether the file has loaded. */
export function useUnloadedAssetUrl(url: string | null) {
  const [open, setOpen] = useState<OpenAssetUrl>({ url, isLoaded: false });
  const next = retainLoadedAssetUrl(open, url);
  if (next !== open) setOpen(next);
  return {
    url: next.url,
    /** Call with false when the file fails after all. */
    setLoaded: (isLoaded: boolean) =>
      setOpen((current) => (current.isLoaded === isLoaded ? current : { ...current, isLoaded })),
  };
}

/** Runs `onSession` each time the environment has connected again. */
export function useNewSession(environmentId: EnvironmentId, onSession: () => void) {
  const sessionGeneration = environmentCatalog.sessionGenerationAtom(environmentId);
  // A listener alone does not compute the atom, so nothing would follow the connection.
  useAtomMount(sessionGeneration);
  useAtomSubscribe(sessionGeneration, onSession);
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
