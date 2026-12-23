import { useAtomMount, useAtomSubscribe, useAtomValue } from "@effect/atom-react";
import {
  type AssetUrlState,
  assetUrlStateFromResult,
  createAssetEnvironmentAtoms,
  createProjectFaviconUrlAtomFamily,
  isAssetUrlRefused,
  type OpenAssetUrl,
  retainLoadedAssetUrl,
  retainShownAssetUrl,
  type ShownAssetUrl,
} from "@t3tools/client-runtime/state/assets";
import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import { executeAtomQuery, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { AssetResource, EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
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
 * {@link useAssetUrlState} for a file shown in place: once resolved, the URL stays through a
 * dropped connection, so what is on screen stays until the host refuses it. A failure while the
 * environment is away says nothing about the file, so only `refused` means it cannot be had.
 */
export function useShownAssetUrl(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
): { readonly state: AssetUrlState; readonly refused: boolean } {
  const { state, waiting } = useAssetUrlQuery(environmentId, resource);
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

/** {@link useShownAssetUrl} for an image, which draws its own failure. */
export function useImageAssetUrlState(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
): AssetUrlState {
  return useShownAssetUrl(environmentId, resource).state;
}

/** `useAssetUrlState` outside React, as it is now. */
export function readAssetUrlState(
  environmentId: EnvironmentId,
  resource: AssetResource,
): AssetUrlState {
  const connection = appAtomRegistry.get(
    environmentSession.preparedConnectionValueAtom(environmentId),
  );
  return assetUrlStateFromResult(
    appAtomRegistry.get(
      assetEnvironment.createUrl({ environmentId, input: { resource } }),
    ) as Parameters<typeof assetUrlStateFromResult>[0],
    connection._tag === "Some" ? connection.value.httpBaseUrl : null,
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
  const emit = () => onChange(readAssetUrlState(environmentId, resource));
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

/**
 * What the host knows of `resource` now, or null when it does not say within `timeoutMs`. Unlike
 * {@link refreshAssetUrl} this leaves the URL that readers show as it is, whatever the answer.
 */
export async function inspectAsset(
  environmentId: EnvironmentId,
  resource: AssetResource,
  timeoutMs: number,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const result = await Promise.race([
    runAtomCommand(
      appAtomRegistry,
      assetEnvironment.inspect,
      { environmentId, input: { resource } },
      { reportFailure: false },
    ),
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), timeoutMs);
    }),
  ]);
  clearTimeout(timer);
  return result === null || result._tag === "Failure" ? null : result.value;
}
