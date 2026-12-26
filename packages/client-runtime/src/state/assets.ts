import type {
  AssetCreateUrlInput,
  AssetCreateUrlResult,
  AssetImageDimensions,
  AssetResource,
} from "@t3tools/contracts/assets";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProjectCloneSnapshot } from "@t3tools/contracts/projectClone";
import { mediaMimeTypeFromExtension } from "@t3tools/shared/mediaPreview";
import { isWindowsAbsolutePath } from "@t3tools/shared/path";
import {
  getProjectFaviconResourceKey,
  isProjectFaviconFallbackUrl,
} from "@t3tools/shared/projectFavicon";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type { ProjectFaviconCache, ProjectFaviconTarget } from "../projectFaviconCache.ts";
import * as AssetUrlMinter from "./assetUrlMinter.ts";
import { resolveAssetUrl } from "./assetUrlMinter.ts";
import * as ProjectFaviconUrls from "./projectFaviconUrls.ts";
import { createEnvironmentQueryAtomFamily, createRuntimeCommand } from "./runtime.ts";
import {
  AssetAccessError,
  AssetSigningKeyLoadError,
  AssetWorkspaceContextResolutionError,
} from "@t3tools/contracts/assets";
import { EnvironmentAuthorizationError } from "@t3tools/contracts/auth";

const ASSET_URL_REFRESH_INTERVAL_MS = 30 * 60_000;
const ASSET_URL_IDLE_TTL_MS = 60 * 60_000;

// Family keys are built here from typed values. Re-decoding them against the wire schema would
// throw in render on a resource the server is the one to reject, such as an over-long path.
function parseAssetCollectionKey(key: string) {
  return JSON.parse(key) as readonly [EnvironmentId, ReadonlyArray<AssetResource>];
}

export const EMPTY_ASSET_URL_ATOM = Atom.make(AsyncResult.initial<never, never>(false)).pipe(
  Atom.withLabel("asset-url:empty"),
);

export type AssetUrlState =
  | { readonly _tag: "Loading" }
  | {
      readonly _tag: "Failure";
      readonly reason?: "missing-file-access";
    }
  | {
      readonly _tag: "Success";
      readonly url: string;
      readonly expiresAt: number;
      readonly sourcePath?: string;
      readonly imageDimensions?: AssetImageDimensions;
      readonly fileRevision?: string;
      readonly mcpAppDocumentProof?: string;
    };

export function blockedAssetUrlState(
  resource: AssetResource | null,
  fileAccess: {
    readonly canReadFiles: boolean;
    readonly isPending: boolean;
    readonly error: string | null;
  },
): AssetUrlState | null {
  if (
    resource === null ||
    fileAccess.canReadFiles ||
    (resource._tag !== "workspace-file" &&
      resource._tag !== "media-file" &&
      resource._tag !== "draft-workspace-file" &&
      !(resource._tag === "native-app-icon" && resource.app._tag === "app-path"))
  ) {
    return null;
  }
  if (fileAccess.isPending) return { _tag: "Loading" };
  return fileAccess.error === null
    ? { _tag: "Failure", reason: "missing-file-access" }
    : { _tag: "Failure" };
}

const isAssetAccessAnswer = Schema.is(
  Schema.Union([AssetAccessError, EnvironmentAuthorizationError]),
);
// Internal environment failures, such as a store read or the signing key, not the file.
const isEnvironmentFault = Schema.is(
  Schema.Union([AssetSigningKeyLoadError, AssetWorkspaceContextResolutionError]),
);
const isFinalAnswer = (error: unknown) => isAssetAccessAnswer(error) && !isEnvironmentFault(error);

/**
 * A re-mint that could not reach the environment says nothing about the file, so the
 * last URL stays while it is still valid. An answer from the environment is final.
 */
function lastUsableResult(
  result: AsyncResult.AsyncResult<AssetCreateUrlResult, unknown>,
  now: number,
) {
  if (result._tag !== "Failure" || Option.isNone(result.previousSuccess)) return result;
  const previous = result.previousSuccess.value;
  return previous.value.expiresAt > now && !isFinalAnswer(Cause.squash(result.cause))
    ? previous
    : result;
}

export function assetUrlStateFromResult(
  input: AsyncResult.AsyncResult<AssetCreateUrlResult, unknown>,
  httpBaseUrl: string | null,
  now: () => number = Date.now,
): AssetUrlState {
  const result = lastUsableResult(input, now());
  if (result._tag === "Failure") return { _tag: "Failure" };
  if (httpBaseUrl === null || result._tag !== "Success") return { _tag: "Loading" };
  const url = resolveAssetUrl(httpBaseUrl, result.value.relativeUrl);
  if (url === null) return { _tag: "Failure" };
  return {
    _tag: "Success",
    url,
    expiresAt: result.value.expiresAt,
    ...(result.value.sourcePath !== undefined ? { sourcePath: result.value.sourcePath } : {}),
    ...(result.value.imageDimensions !== undefined
      ? { imageDimensions: result.value.imageDimensions }
      : {}),
    ...(result.value.fileRevision !== undefined ? { fileRevision: result.value.fileRevision } : {}),
    ...(result.value.mcpAppDocumentProof !== undefined
      ? { mcpAppDocumentProof: result.value.mcpAppDocumentProof }
      : {}),
  };
}

type ResolvedAssetUrl = Extract<AssetUrlState, { readonly _tag: "Success" }>;

export interface ShownAssetUrl {
  readonly key: string;
  readonly state: ResolvedAssetUrl;
}

/**
 * Whether the host answered that it will not serve the asset. A failure while the environment
 * is not connected, or while the query runs again, says nothing about the file.
 */
export function isAssetUrlRefused(
  state: AssetUrlState,
  connectionPhase: EnvironmentConnectionPhase | undefined,
  waiting: boolean,
): boolean {
  return (
    state._tag === "Failure" &&
    (state.reason === "missing-file-access" || (connectionPhase === "connected" && !waiting))
  );
}

/**
 * The URL an image keeps showing. A dropped connection clears the route and fails the query, so
 * only an answer from the host replaces or removes it: the image on screen is already loaded.
 */
export function retainShownAssetUrl(
  shown: ShownAssetUrl | null,
  key: string,
  state: { readonly _tag: "Loading" | "Failure" } | ResolvedAssetUrl,
  refused: boolean,
): ShownAssetUrl | null {
  const kept = shown?.key === key ? shown : null;
  if (state._tag === "Success") {
    return kept !== null &&
      kept.state.url === state.url &&
      kept.state.expiresAt === state.expiresAt &&
      kept.state.fileRevision === state.fileRevision &&
      kept.state.imageDimensions === state.imageDimensions
      ? kept
      : { key, state };
  }
  return refused ? null : kept;
}

export interface OpenAssetUrl {
  readonly url: string | null;
  readonly isLoaded: boolean;
}

/**
 * The URL an open file uses. One minted again, as after a reconnect, replaces it only while the
 * file has not loaded, so what is on screen does not load a second time.
 */
export function retainLoadedAssetUrl(open: OpenAssetUrl, latest: string | null): OpenAssetUrl {
  return latest === null || latest === open.url || open.isLoaded
    ? open
    : { url: latest, isLoaded: false };
}

type AssetUrlTarget = {
  readonly environmentId: EnvironmentId;
  readonly input: { readonly resource: AssetResource };
};

const parseAssetUrlKey = (key: string) =>
  JSON.parse(key) as readonly [EnvironmentId, AssetResource];

const parseRevisionedAssetUrlKey = (key: string) =>
  JSON.parse(key) as readonly [EnvironmentId, AssetResource, string | null];

const isSettled = (result: AsyncResult.AsyncResult<unknown, unknown>) =>
  !AsyncResult.isInitial(result) && !result.waiting;

const KEEP_URL_MIN_LIFE_MS = 5 * 60_000;

/**
 * A re-mint signs a new URL even when the file is unchanged, and a new URL reloads the image.
 * Keep the shown URL while the server reports the same file revision and it has time left.
 */
function keepUnchangedFile(
  shown: AsyncResult.AsyncResult<AssetCreateUrlResult, unknown>,
  next: AsyncResult.AsyncResult<AssetCreateUrlResult, unknown>,
  now: number,
) {
  if (shown._tag === "Success" && next._tag === "Failure") {
    return AsyncResult.failure(next.cause, {
      previousSuccess: Option.some(shown),
      waiting: next.waiting,
    });
  }
  if (
    shown._tag !== "Success" ||
    next._tag !== "Success" ||
    next.value.fileRevision === undefined ||
    next.value.fileRevision !== shown.value.fileRevision ||
    shown.value.expiresAt - now <= KEEP_URL_MIN_LIFE_MS
  ) {
    return next;
  }
  const kept = AsyncResult.success(shown.value);
  return next.waiting ? AsyncResult.waiting(kept) : kept;
}

/**
 * The URL is minted per resource and shared across revisions, so reading a
 * different revision (even an earlier one after a revert) re-mints it. An
 * in-flight mint is shared only on first read; after an edit the server must
 * re-read the file, so the re-mint waits for that mint to settle.
 */
export function makeRevisionedAssetUrlFamily(
  createUrl: (
    target: AssetUrlTarget,
  ) => Atom.Atom<AsyncResult.AsyncResult<AssetCreateUrlResult, unknown>>,
  now: () => number = Date.now,
) {
  // Outside the nodes: a node is dropped once unmounted, and the next read of
  // its revision must still see the revisions minted since. Never pruned on
  // purpose: pruning would forget the revision and re-mint on the next mount.
  // It holds one short entry per file shown, and goes with the registry.
  const mintedUnder = new WeakMap<AtomRegistry.AtomRegistry, Map<string, string | null>>();
  // Also per resource: a new revision builds a new node, which must keep the URL on screen.
  const shownUnder = new WeakMap<
    AtomRegistry.AtomRegistry,
    Map<string, AsyncResult.AsyncResult<AssetCreateUrlResult, unknown>>
  >();
  const family = Atom.family((key: string) => {
    const [environmentId, resource, revision] = parseRevisionedAssetUrlKey(key);
    const resourceKey = JSON.stringify([environmentId, resource]);
    const query = createUrl({ environmentId, input: { resource } });
    return Atom.transform(
      query,
      (get) => {
        let minted = mintedUnder.get(get.registry);
        if (minted === undefined) {
          minted = new Map();
          mintedUnder.set(get.registry, minted);
        }
        const firstRead = !minted.has(resourceKey);
        let pending = minted.get(resourceKey) !== revision;
        const current = get.once(query);
        if (pending && (firstRead || isSettled(current))) {
          pending = false;
          minted.set(resourceKey, revision);
          if (isSettled(current)) get.refresh(query);
        }
        let shownByResource = shownUnder.get(get.registry);
        if (shownByResource === undefined) {
          shownByResource = new Map();
          shownUnder.set(get.registry, shownByResource);
        }
        const show = (value: AsyncResult.AsyncResult<AssetCreateUrlResult, unknown>) => {
          const previous = shownByResource.get(resourceKey);
          const shown = previous === undefined ? value : keepUnchangedFile(previous, value, now());
          shownByResource.set(resourceKey, shown);
          return shown;
        };
        get.subscribe(query, (value) => {
          get.setSelf(show(value));
          if (!pending || !isSettled(value)) return;
          pending = false;
          minted.set(resourceKey, revision);
          get.refresh(query);
        });
        return show(get.once(query));
      },
      { initialValueTarget: query },
      // No idle TTL: each mount rebuilds the node, so a revision read again after
      // another one is compared against the record instead of a cached node.
    ).pipe(Atom.setIdleTTL(0));
  });
  return (target: AssetUrlTarget & { readonly revision: string | null }) =>
    family(JSON.stringify([target.environmentId, target.input.resource, target.revision]));
}

const isExpiring = (result: AsyncResult.AsyncResult<AssetCreateUrlResult, unknown>, now: number) =>
  result._tag === "Success" &&
  !result.waiting &&
  result.value.expiresAt - now <= KEEP_URL_MIN_LIFE_MS;

/**
 * The refresh interval runs on a timer that stops while the computer sleeps, and a
 * loopback session survives the sleep, so URLs that expired meanwhile stay cached.
 * Mounting and waking re-mint a URL that has expired or is about to.
 */
function remintExpiringOnWake(
  createUrl: (
    target: AssetUrlTarget,
  ) => Atom.Atom<AsyncResult.AsyncResult<AssetCreateUrlResult, unknown>>,
  subscribeWake: (wake: () => void) => () => void,
  now: () => number = Date.now,
) {
  const wakes = Atom.make((get) => {
    let count = 0;
    get.addFinalizer(subscribeWake(() => get.setSelf((count += 1))));
    return count;
  });
  const family = Atom.family((key: string) => {
    const [environmentId, resource] = parseAssetUrlKey(key);
    const query = createUrl({ environmentId, input: { resource } });
    return Atom.transform(
      query,
      (get) => {
        const remintIfExpiring = () => {
          if (isExpiring(get.once(query), now())) get.refresh(query);
        };
        get.subscribe(query, (value) => get.setSelf(value));
        get.subscribe(wakes, remintIfExpiring);
        remintIfExpiring();
        return get.once(query);
      },
      { initialValueTarget: query },
      // Only URLs on screen re-mint on a wake; a cached one re-mints when mounted again.
    ).pipe(Atom.setIdleTTL(0));
  });
  return (target: AssetUrlTarget) =>
    family(JSON.stringify([target.environmentId, target.input.resource]));
}

export function createAssetEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<
    EnvironmentRegistry.EnvironmentRegistry | AssetUrlMinter.AssetUrlMinter | R,
    E
  >,
  localMediaEnvironment?: Atom.Atom<{
    readonly environmentId: EnvironmentId;
    readonly httpBaseUrl: string;
  } | null>,
  options?: {
    /** Calls `wake` when the app returns to the foreground, such as after the computer sleeps. */
    readonly subscribeWake?: (wake: () => void) => () => void;
  },
) {
  const execute = Effect.fn("assets.createUrl")(function* (input: AssetCreateUrlInput) {
    const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
    const minter = yield* AssetUrlMinter.AssetUrlMinter;
    const result = yield* minter.mint(input).pipe(Effect.result);
    if (Result.isSuccess(result)) return result.success;
    const error = result.failure;
    const resource = input.resource;
    const local = localMediaEnvironment
      ? (yield* AtomRegistry.AtomRegistry).get(localMediaEnvironment)
      : null;
    if (
      !local ||
      local.environmentId === supervisor.target.environmentId ||
      !(
        error._tag === "AssetWorkspaceAssetNotFoundError" ||
        error._tag === "AssetWorkspaceAssetInspectionError" ||
        error._tag === "AssetWorkspaceContextNotFoundError"
      ) ||
      resource._tag !== "media-file" ||
      resource.hostOnly ||
      !(resource.path.startsWith("/") || isWindowsAbsolutePath(resource.path)) ||
      mediaMimeTypeFromExtension(resource.path.slice(resource.path.lastIndexOf("."))) === null
    )
      return yield* error;
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    // Map the full cause so retry defects and interruption survive.
    const asset = yield* registry
      .run(local.environmentId, minter.mint(input))
      .pipe(Effect.catchCause((cause) => Effect.failCause(Cause.map(cause, () => error))));
    return { ...asset, relativeUrl: new URL(asset.relativeUrl, local.httpBaseUrl).href };
  });
  const createUrlQuery = createEnvironmentQueryAtomFamily(runtime, {
    label: "environment-data:assets:create-url",
    execute,
    // Each mint signs a new URL, so a remounted reader reuses its URL until renewal is due.
    staleTimeMs: ASSET_URL_REFRESH_INTERVAL_MS,
    idleTtlMs: ASSET_URL_IDLE_TTL_MS,
    refreshIntervalMs: ASSET_URL_REFRESH_INTERVAL_MS,
    refreshTrigger: ({ input }) =>
      input.resource._tag === "media-file" ? localMediaEnvironment : undefined,
  });
  const subscribeWake = options?.subscribeWake;
  const createUrl =
    subscribeWake === undefined
      ? createUrlQuery
      : remintExpiringOnWake(createUrlQuery, subscribeWake);
  const createUrlsFamily = Atom.family((key: string) => {
    const [environmentId, resources] = parseAssetCollectionKey(key);
    return Atom.make((get) =>
      resources.map((resource) =>
        get(
          createUrl({
            environmentId,
            input: { resource },
          }),
        ),
      ),
    ).pipe(
      Atom.setIdleTTL(ASSET_URL_IDLE_TTL_MS),
      Atom.withLabel(`environment-data:assets:create-urls:${key}`),
    );
  });

  return {
    createUrl,
    createUrls: (target: {
      readonly environmentId: EnvironmentId;
      readonly resources: ReadonlyArray<AssetResource>;
    }) => createUrlsFamily(JSON.stringify([target.environmentId, target.resources])),
  };
}

/**
 * A project's icon URL from {@link ProjectFaviconUrls}, or null while it has none. With an image
 * cache it is the cached image instead, and the server's "no icon file" placeholder reads as null.
 * `refresh` mints the URL again, for a choice of icon path or an image that failed to load.
 */
export function createProjectFaviconUrlAtomFamily<R, E>(input: {
  readonly runtime: Atom.AtomRuntime<ProjectFaviconUrls.ProjectFaviconUrls | R, E>;
  readonly imageCache?: ProjectFaviconCache;
  readonly projectClones?: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<ReadonlyArray<ProjectCloneSnapshot>>;
}) {
  const decodeKey = Schema.decodeUnknownSync(
    Schema.Tuple([EnvironmentId, Schema.String, Schema.NullOr(Schema.String)]),
  );
  const { runtime, projectClones } = input;
  const refreshUrl = (target: ProjectFaviconTarget) =>
    Effect.flatMap(ProjectFaviconUrls.ProjectFaviconUrls, (urls) => urls.refresh(target));
  const family = Atom.family((key: string) => {
    const [environmentId, cwd, path] = decodeKey(JSON.parse(key));
    const target = { environmentId, cwd, faviconPath: path };
    const urlResult = runtime.atom(
      Stream.unwrap(
        Effect.map(ProjectFaviconUrls.ProjectFaviconUrls, (urls) => urls.changes(target)),
      ),
      { initialValue: null },
    );
    // A cloned project exists before its files do, and the server reports its
    // icon missing until the clone lands. Ask again whenever the clone's phase
    // changes: the first list a client sees may already say done.
    const clonePhase =
      projectClones &&
      Atom.make(
        (get) =>
          get(projectClones(environmentId)).find((clone) => clone.destinationPath === cwd)?.phase ??
          null,
      );
    const cloneRefresh =
      clonePhase &&
      runtime.atom((get) => {
        get(clonePhase);
        return Option.isNone(get.self()) ? Effect.void : refreshUrl(target);
      });
    const resolvedUrl = Atom.make((get): string | null => {
      if (cloneRefresh) get.mount(cloneRefresh);
      return AsyncResult.getOrElse(get(urlResult), () => null);
    }).pipe(Atom.setIdleTTL(ASSET_URL_IDLE_TTL_MS));
    const cache = input.imageCache;
    if (!cache) return resolvedUrl;

    const image = Atom.make((get) => {
      get(urlResult);
      const url = get(resolvedUrl);
      return Effect.promise((signal) => cache.resolve(target, url, signal));
    }).pipe(Atom.setIdleTTL(ASSET_URL_IDLE_TTL_MS));

    return Atom.make((get): string | null => {
      const result = get(image);
      if (isProjectFaviconFallbackUrl(get(resolvedUrl))) return null;
      return AsyncResult.getOrElse(result, () => cache.peek(target));
    }).pipe(Atom.setIdleTTL(ASSET_URL_IDLE_TTL_MS));
  });
  const refresh = createRuntimeCommand(runtime, {
    label: "project-favicon-url:refresh",
    execute: (target: ProjectFaviconTarget) => refreshUrl(target),
  });
  return Object.assign(
    (target: ProjectFaviconTarget) =>
      family(getProjectFaviconResourceKey(target.environmentId, target.cwd, target.faviconPath)),
    { refresh },
  );
}

export { resolveAssetUrl } from "./assetUrlMinter.ts";
export * as AssetUrlMinter from "./assetUrlMinter.ts";
export * as ProjectFaviconUrls from "./projectFaviconUrls.ts";
