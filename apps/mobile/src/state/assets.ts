import { useAtomMount, useAtomSubscribe, useAtomValue } from "@effect/atom-react";
import { MarkedText, messageFromError, translatableMessage } from "@t3tools/client-runtime/errors";
import { resolveFilesystemReadAccess } from "@t3tools/client-runtime/state/filesystem";
import {
  assetUrlStateFromResult,
  blockedAssetUrlState,
  createAssetEnvironmentAtoms,
  createProjectFaviconUrlAtomFamily,
  EMPTY_ASSET_URL_ATOM,
  makeRevisionedAssetUrlFamily,
  retainShownAssetUrl,
  type ShownAssetUrl,
} from "@t3tools/client-runtime/state/assets";
import { executeAtomQuery, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { msg, useMessages } from "gt-react-native";
import { useState } from "react";
import type { AssetResource, EnvironmentId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Atom, AsyncResult } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { projectFaviconDatabaseCache } from "../lib/projectFaviconDatabaseCache";
import { type AssetUrlState, deriveAssetUrlState } from "./asset-url-state";
import { appAtomRegistry } from "./atom-registry";
import { environmentProjectCloneListAtom } from "./projectClones";
import { environmentSession, usePreparedConnection } from "./session";
import { useEnvironmentPresentation } from "./presentation";
import { useEnvironmentQuery } from "./query";
import { useAtomQueryRunner } from "./use-atom-query-runner";

export type { AssetUrlFailureReason, AssetUrlState } from "./asset-url-state";

export const assetEnvironment = createAssetEnvironmentAtoms(connectionAtomRuntime);

export const projectFaviconUrlAtom = createProjectFaviconUrlAtomFamily({
  runtime: connectionAtomRuntime,
  imageCache: projectFaviconDatabaseCache,
  projectClones: environmentProjectCloneListAtom,
});

const revisionedAssetUrl = makeRevisionedAssetUrlFamily(assetEnvironment.createUrl);
// Asset URLs live an hour, and a player pins its URL for every later range request (seeks
// included). Reuse only a link minted in the last five minutes, so a pinned one is barely
// older than a link minted at Play.
const PLAYBACK_URL_MIN_LIFE_MS = 55 * 60_000;

export function isPlayableAssetUrlFresh(expiresAt: number): boolean {
  return expiresAt - Date.now() > PLAYBACK_URL_MIN_LIFE_MS;
}

/**
 * Pass `revision` for a host file whose bytes can change under the same path; each new
 * revision re-mints the URL so the image reloads.
 */
export function useAssetUrlState(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
  revision?: string | null,
): AssetUrlState {
  return useDerivedAssetUrlState(environmentId, resource, revision, true);
}

/**
 * {@link useAssetUrlState} for an image shown in place: once resolved, the URL stays through a
 * dropped connection, so the loaded image stays on screen until the host refuses it.
 */
export function useImageAssetUrlState(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
  revision?: string | null,
): AssetUrlState {
  const state = useDerivedAssetUrlState(environmentId, resource, revision, false);
  const key = JSON.stringify([environmentId, resource]);
  const [shown, setShown] = useState<ShownAssetUrl | null>(null);
  const next = retainShownAssetUrl(
    shown,
    key,
    state,
    state._tag === "Failure" && state.reason !== "disconnected",
  );
  if (next !== shown) setShown(next);
  return state._tag === "Success" ? state : (next?.state ?? state);
}

function useDerivedAssetUrlState(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
  revision: string | null | undefined,
  requiresConnection: boolean,
): AssetUrlState {
  const fileAccessSession = useEnvironmentQuery(
    environmentId === null ? null : environmentSession.sessionStateAtom(environmentId),
  );
  const messages = useMessages();
  const fileEnvironment = useEnvironmentPresentation(environmentId);
  const fileAccess = resolveFilesystemReadAccess(
    {
      isCatalogReady: fileEnvironment.isReady,
      connection: fileEnvironment.presentation?.connection ?? null,
      session: fileAccessSession.data,
      sessionError: fileAccessSession.error,
    },
    messages,
  );
  const blocked = blockedAssetUrlState(resource, fileAccess);
  const preparedConnection = usePreparedConnection(environmentId);
  const connectionPhase = fileEnvironment.presentation?.connection.phase ?? "available";
  const result = useAtomValue(
    blocked !== null || environmentId === null || resource === null
      ? EMPTY_ASSET_URL_ATOM
      : revision === undefined
        ? assetEnvironment.createUrl({ environmentId, input: { resource } })
        : revisionedAssetUrl({ environmentId, input: { resource }, revision }),
  );
  const shared =
    blocked ??
    assetUrlStateFromResult(
      result,
      preparedConnection._tag === "Some" ? preparedConnection.value.httpBaseUrl : null,
    );
  return deriveAssetUrlState({
    connectionPhase,
    requiresConnection,
    shared: shared._tag === "Failure" && result.waiting ? { _tag: "Loading" } : shared,
  });
}

export function useAssetUrl(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
): string | null {
  const state = useAssetUrlState(environmentId, resource);
  return state._tag === "Success" ? state.url : null;
}

/** Retry and sharing must reauthorize files that may have been replaced on disk. */
export function useRefreshAssetUrl(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
): () => Promise<string | null> {
  const refresh = useRefreshAssetUrlSuccess(environmentId, resource);
  return async () => (await refresh())?.url ?? null;
}

/** {@link useRefreshAssetUrl} that also returns the server's file revision. */
export function useRefreshAssetUrlSuccess(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
) {
  const createUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    refresh: true,
    reportFailure: false,
  });
  return async () => {
    if (environmentId === null || resource === null) return null;
    const connectionAtom = environmentSession.preparedConnectionValueAtom(environmentId);
    if (appAtomRegistry.get(connectionAtom)._tag === "None") return null;
    const result = await createUrl({ environmentId, input: { resource } });
    const connection = appAtomRegistry.get(connectionAtom);
    if (connection._tag === "None") return null;
    const state = assetUrlStateFromResult(result, connection.value.httpBaseUrl);
    return state._tag === "Success" ? state : null;
  };
}

/**
 * {@link useRefreshAssetUrl} for async tasks that resolve several resources at once. Resolves
 * null without a connection and rejects with the server's error when it refuses the URL.
 */
export async function refreshAssetUrl(
  environmentId: EnvironmentId,
  resource: AssetResource,
  signal?: AbortSignal,
): Promise<string | null> {
  return (await getPlayableAssetUrl(environmentId, resource, { force: true, signal }))?.url ?? null;
}

function preparePlaybackQuery(
  environmentId: EnvironmentId,
  resource: AssetResource,
  signal: AbortSignal | undefined,
  force = false,
) {
  const connectionAtom = environmentSession.preparedConnectionValueAtom(environmentId);
  const current = appAtomRegistry.get(connectionAtom);
  if (current._tag === "None" || signal?.aborted) return null;
  const atom = assetEnvironment.createUrl({ environmentId, input: { resource } });
  if (!force) {
    const result = appAtomRegistry.get(atom);
    const cached = assetUrlStateFromResult(result, current.value.httpBaseUrl);
    if (cached._tag === "Success" && isPlayableAssetUrlFresh(cached.expiresAt)) {
      return { atom, connectionAtom, cachedUrl: cached.url };
    }
    // A suspended app can miss interval renewal. A non-refreshing read would return the
    // same expired URL (or cached failure); invalidate only a settled, unusable value.
    if (result._tag !== "Initial" && !result.waiting) appAtomRegistry.refresh(atom);
  }
  return { atom, connectionAtom, cachedUrl: null };
}

export async function prefetchAssetUrl(
  environmentId: EnvironmentId,
  resource: AssetResource,
  signal: AbortSignal,
) {
  const query = preparePlaybackQuery(environmentId, resource, signal);
  if (!query || query.cachedUrl !== null) return;
  await executeAtomQuery(appAtomRegistry, query.atom, {
    refresh: false,
    reportFailure: false,
    reportDefect: false,
    signal,
  });
}

export async function getPlayableAssetUrl(
  environmentId: EnvironmentId,
  resource: AssetResource,
  { force = false, signal }: { force?: boolean; signal?: AbortSignal | undefined } = {},
): Promise<{ url: string; fromCache: boolean } | null> {
  const query = preparePlaybackQuery(environmentId, resource, signal, force);
  if (!query) return null;
  const { atom, connectionAtom, cachedUrl } = query;
  if (cachedUrl !== null) return { url: cachedUrl, fromCache: true };
  const resolve = async (refresh: boolean) => {
    const result = await executeAtomQuery(appAtomRegistry, atom, {
      label: atom.label?.[0] ?? "asset url",
      refresh,
      reportFailure: false,
      ...(signal ? { signal } : {}),
    });
    if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    // A route can change while the query runs; resolve against the connection now current.
    const connection = appAtomRegistry.get(connectionAtom);
    if (connection._tag === "None" || signal?.aborted) return null;
    const state = assetUrlStateFromResult(result, connection.value.httpBaseUrl);
    return state._tag === "Success" ? state : null;
  };
  // Even a forced query can join a mint already in flight when the app was suspended.
  let remainingRefreshes = 1;
  let state = await resolve(force);
  while (state && !isPlayableAssetUrlFresh(state.expiresAt) && remainingRefreshes > 0) {
    if (signal?.aborted) return null;
    remainingRefreshes--;
    state = await resolve(true);
  }
  if (!state || state.expiresAt <= Date.now()) return null;
  return { url: state.url, fromCache: false };
}

export interface AuthorizedAssetUrl {
  readonly url: string;
  readonly authorizedAt: number;
}

interface FreshAssetUrlKey {
  readonly environmentId: EnvironmentId | null;
  readonly resource: AssetResource;
  /** A reconnect changes the base URL, and any URL minted against the old one is unusable. */
  readonly httpBaseUrl: string | null;
  /** Bumped by Retry so a file replaced on disk is reauthorized. */
  readonly revision: number;
}

class AssetUrlUnavailableError extends Schema.TaggedError<AssetUrlUnavailableError>()(
  "AssetUrlUnavailableError",
  {
    message: Schema.String,
    i18nMessage: Schema.optionalKey(MarkedText),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

// Plain-object keys compare structurally (Effect `Equal`/`Hash`).
const freshAssetUrlFamily = Atom.family((key: FreshAssetUrlKey) =>
  Atom.make(
    Effect.tryPromise({
      try: async (signal) =>
        key.environmentId === null
          ? null
          : await refreshAssetUrl(key.environmentId, key.resource, signal).catch(() => null),
      catch: (cause) =>
        new AssetUrlUnavailableError({
          ...(cause instanceof Error
            ? messageFromError(cause)
            : translatableMessage(msg("The attachment is unavailable."))),
          cause,
        }),
    }).pipe(
      Effect.flatMap((url) =>
        url
          ? Effect.map(Clock.currentTimeMillis, (authorizedAt): AuthorizedAssetUrl => ({
              url,
              authorizedAt,
            }))
          : Effect.fail(
              new AssetUrlUnavailableError({
                ...translatableMessage(msg("Reconnect to this environment and try again.")),
              }),
            ),
      ),
    ),
  ).pipe(Atom.withLabel("fresh-asset-url")),
);

const noFreshAssetUrl = Atom.make(
  AsyncResult.initial<AuthorizedAssetUrl, AssetUrlUnavailableError>(),
).pipe(Atom.withLabel("fresh-asset-url:none"));
const noSessionGeneration = Atom.make(0);

/**
 * A signed URL minted when the reader mounts, not a cached one: cached links can
 * expire while the client is suspended.
 */
export function useFreshAssetUrl(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
  revision: number,
): AsyncResult.AsyncResult<AuthorizedAssetUrl, Error> {
  const connection = usePreparedConnection(environmentId);
  const httpBaseUrl = connection._tag === "Some" ? connection.value.httpBaseUrl : null;
  const atom =
    resource === null
      ? noFreshAssetUrl
      : freshAssetUrlFamily({ environmentId, resource, httpBaseUrl, revision });
  // Minting fails at once while the environment is unreachable; mint again once a new session is
  // up instead of keeping the error until Retry.
  const sessionGeneration =
    environmentId === null
      ? noSessionGeneration
      : environmentCatalog.sessionGenerationAtom(environmentId);
  // A listener alone does not compute the atom, so nothing would follow the connection.
  useAtomMount(sessionGeneration);
  useAtomSubscribe(sessionGeneration, () => {
    if (AsyncResult.isFailure(appAtomRegistry.get(atom))) appAtomRegistry.refresh(atom);
  });
  return useAtomValue(atom);
}
