import { useAtomMount, useAtomSubscribe, useAtomValue } from "@effect/atom-react";
import { MarkedText, messageFromError, translatableMessage } from "@t3tools/client-runtime/errors";
import { resolveFilesystemReadAccess } from "@t3tools/client-runtime/state/filesystem";
import {
  assetUrlStateFromResult,
  blockedAssetUrlState,
  createAssetEnvironmentAtoms,
  createProjectFaviconUrlAtomFamily,
  EMPTY_ASSET_URL_ATOM,
  isAssetUrlRefused,
  makeRevisionedAssetUrlFamily,
  type OpenAssetUrl,
  retainOpenAssetUrl,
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
import { useEnvironmentConnection } from "./presentation";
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
  const state = useDerivedAssetUrlState(environmentId, resource, revision, true);
  const key = JSON.stringify([environmentId, resource]);
  const [open, setOpen] = useState<OpenAssetUrl<
    Extract<AssetUrlState, { readonly _tag: "Success" }>
  > | null>(null);
  const next = retainOpenAssetUrl(
    open,
    key,
    state._tag === "Success" ? state : null,
    state._tag === "Failure" && state.reason !== "disconnected",
  );
  if (next !== open) setOpen(next);
  return {
    ...(state._tag === "Success" ? state : (next?.state ?? state)),
    returns: next?.returns ?? 0,
  };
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
  const fileEnvironment = useEnvironmentConnection(environmentId);
  const fileAccess = resolveFilesystemReadAccess(
    {
      isCatalogReady: fileEnvironment.isReady,
      connection: fileEnvironment.connection,
      session: fileAccessSession.data,
      sessionError: fileAccessSession.error,
    },
    messages,
  );
  const blocked = blockedAssetUrlState(resource, fileAccess);
  const preparedConnection = usePreparedConnection(environmentId);
  const connectionPhase = fileEnvironment.connection?.phase ?? "available";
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

/** Explicit playback and sharing must reauthorize files that may have been replaced on disk. */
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
  const connection = usePreparedConnection(environmentId);
  const httpBaseUrl = connection._tag === "Some" ? connection.value.httpBaseUrl : null;
  const createUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    refresh: true,
    reportFailure: false,
  });
  return async () => {
    if (environmentId === null || resource === null || httpBaseUrl === null) return null;
    const state = assetUrlStateFromResult(
      await createUrl({ environmentId, input: { resource } }),
      httpBaseUrl,
    );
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
  const connectionAtom = environmentSession.preparedConnectionValueAtom(environmentId);
  if (appAtomRegistry.get(connectionAtom)._tag === "None") return null;
  const atom = assetEnvironment.createUrl({ environmentId, input: { resource } });
  const result = await executeAtomQuery(appAtomRegistry, atom, {
    label: atom.label?.[0] ?? "asset url",
    refresh: true,
    reportFailure: false,
    ...(signal ? { signal } : {}),
  });
  if (result._tag === "Failure") throw squashAtomCommandFailure(result);
  // A route can change while the query runs; resolve against the connection now current.
  const connection = appAtomRegistry.get(connectionAtom);
  if (connection._tag === "None") return null;
  const state = assetUrlStateFromResult(result, connection.value.httpBaseUrl);
  return state._tag === "Success" ? state.url : null;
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
): {
  readonly result: AsyncResult.AsyncResult<AuthorizedAssetUrl, Error>;
  /** Times a URL was minted again after the open one was kept; the viewer keys on it. */
  readonly returns: number;
} {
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
  const result = useAtomValue(atom);
  const connectionPhase = useEnvironmentConnection(environmentId).connection?.phase;
  // A file that is already open keeps its URL while the environment is away: only a mint the
  // connected host answered with a failure says the file is gone.
  const [open, setOpen] = useState<OpenAssetUrl<AuthorizedAssetUrl> | null>(null);
  const next = retainOpenAssetUrl(
    open,
    JSON.stringify([environmentId, resource, revision]),
    AsyncResult.isSuccess(result) && !result.waiting ? result.value : null,
    httpBaseUrl !== null &&
      isAssetUrlRefused(
        AsyncResult.isFailure(result) ? { _tag: "Failure" } : { _tag: "Loading" },
        connectionPhase,
        result.waiting,
      ),
  );
  if (next !== open) setOpen(next);
  return {
    result: next?.kept ? AsyncResult.success(next.state) : result,
    returns: next?.returns ?? 0,
  };
}
