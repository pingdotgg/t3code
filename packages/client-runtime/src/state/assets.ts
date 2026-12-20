import {
  ASSET_CREATE_URLS_MAX_BATCH,
  type AssetCreateUrlInput,
  type AssetCreateUrlResult,
  type AssetImageDimensions,
  type AssetResource,
  assetResourceRequiresFilesystemRead,
  EnvironmentId,
  ProjectId,
  type ProjectCloneSnapshot,
  WS_METHODS,
} from "@t3tools/contracts";
import { mediaMimeTypeFromExtension } from "@t3tools/shared/mediaPreview";
import { isWindowsAbsolutePath } from "@t3tools/shared/path";
import {
  getProjectFaviconResourceKey,
  isProjectFaviconFallbackUrl,
} from "@t3tools/shared/projectFavicon";
import { routineSpan } from "@t3tools/shared/routineSpan";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Semaphore from "effect/Semaphore";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import { joinUrlPath } from "../environment/endpoint.ts";
import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { isRpcClientError, request, requestInSession, sessionHasRpcMethod } from "../rpc/client.ts";
import type * as RpcSession from "../rpc/session.ts";
import type { ProjectFaviconCache, ProjectFaviconTarget } from "../projectFaviconCache.ts";
import { createEnvironmentQueryAtomFamily } from "./runtime.ts";

const ASSET_URL_REFRESH_INTERVAL_MS = 30 * 60_000;
const ASSET_URL_IDLE_TTL_MS = 60 * 60_000;
export const ASSET_URL_MAX_IN_FLIGHT = 6;
const ASSET_URL_BATCH_SIZE = Math.min(32, ASSET_CREATE_URLS_MAX_BATCH);

// Family keys are built here from typed values. Re-decoding them against the wire schema would
// throw in render on a resource the server is the one to reject, such as an over-long path.
function parseAssetCollectionKey(key: string) {
  return JSON.parse(key) as readonly [EnvironmentId, ReadonlyArray<AssetResource>];
}

export function resolveAssetUrl(httpBaseUrl: string, relativeUrl: string): string | null {
  if (
    relativeUrl.startsWith("http://") ||
    relativeUrl.startsWith("https://") ||
    relativeUrl.startsWith("blob:") ||
    relativeUrl.startsWith("data:")
  ) {
    return relativeUrl;
  }
  try {
    return joinUrlPath(httpBaseUrl, relativeUrl);
  } catch {
    return null;
  }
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

export const MISSING_FILE_ACCESS_MESSAGE =
  "This connection cannot read host files. Pair again with a new link to view it.";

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

export function assetUrlStateFromResult(
  result: AsyncResult.AsyncResult<AssetCreateUrlResult, unknown>,
  httpBaseUrl: string | null,
  noiseAssetOrigin?: string,
): AssetUrlState {
  if (result._tag === "Failure") return { _tag: "Failure" };
  if (httpBaseUrl === null || result._tag !== "Success") return { _tag: "Loading" };
  const url =
    result.value.relativeUrl.startsWith("http://") ||
    result.value.relativeUrl.startsWith("https://") ||
    result.value.relativeUrl.startsWith("blob:") ||
    result.value.relativeUrl.startsWith("data:")
      ? result.value.relativeUrl
      : noiseAssetOrigin
        ? result.value.relativeUrl.startsWith("/api/assets/")
          ? noiseAssetOrigin + result.value.relativeUrl
          : null
        : resolveAssetUrl(httpBaseUrl, result.value.relativeUrl);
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

type AssetUrlTarget = {
  readonly environmentId: EnvironmentId;
  readonly input: { readonly resource: AssetResource };
};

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
  if (
    shown._tag !== "Success" ||
    next._tag !== "Success" ||
    shown.value.relativeUrl.startsWith("blob:") ||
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

type LocalMediaEnvironment = {
  readonly environmentId: EnvironmentId;
  readonly httpBaseUrl: string;
};

export function createAssetEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
  localMediaEnvironment?: Atom.Atom<LocalMediaEnvironment | null>,
) {
  const remoteMediaFallbackSignal = localMediaEnvironment
    ? Atom.family((environmentId: EnvironmentId) =>
        Atom.make((get): string | null => {
          const local = get(localMediaEnvironment);
          return local === null || local.environmentId === environmentId
            ? null
            : `${local.environmentId}\0${local.httpBaseUrl}`;
        }).pipe(Atom.setIdleTTL(ASSET_URL_IDLE_TTL_MS)),
      )
    : undefined;
  // A thread with hundreds of images asks for hundreds of URLs at once. Over a slow remote
  // they would all wait on one socket and read as stalled, so each environment gets a few
  // at a time. A query that is interrupted, such as by a new session, gives its slot back.
  const mintLimits = new Map<EnvironmentId, Semaphore.Semaphore>();
  const getMintLimit = (environmentId: EnvironmentId) => {
    let limit = mintLimits.get(environmentId);
    if (limit === undefined) {
      limit = Semaphore.makeUnsafe(ASSET_URL_MAX_IN_FLIGHT);
      mintLimits.set(environmentId, limit);
    }
    return limit;
  };
  const mintSingle = (environmentId: EnvironmentId, input: AssetCreateUrlInput) =>
    request(WS_METHODS.assetsCreateUrl, input).pipe(getMintLimit(environmentId).withPermit);
  type AssetMintError = Effect.Error<ReturnType<typeof mintSingle>>;

  interface PendingAssetMint {
    readonly resource: AssetResource;
    readonly deferred: Deferred.Deferred<AssetCreateUrlResult, AssetMintError>;
    cancelled: boolean;
  }
  interface AssetMintBatch {
    readonly items: Array<PendingAssetMint>;
    readonly flushNow: Deferred.Deferred<void>;
    activeCount: number;
    flushed: boolean;
    fiber: Fiber.Fiber<void> | undefined;
  }
  const batchSupport = new WeakMap<RpcSession.RpcSession, boolean>();
  const pendingBatches = new WeakMap<RpcSession.RpcSession, Map<boolean, AssetMintBatch>>();
  const isBatchUnsupportedCause = (cause: Cause.Cause<unknown>) =>
    cause.reasons.some(
      (reason) =>
        Cause.isDieReason(reason) ||
        (Cause.isFailReason(reason) &&
          isRpcClientError(reason.error) &&
          reason.error.reason._tag === "RpcClientDefect"),
    );

  const flushBatch = Effect.fnUntraced(function* (
    session: RpcSession.RpcSession,
    requiresFs: boolean,
    batch: AssetMintBatch,
    environmentId: EnvironmentId,
  ) {
    if (batch.flushed) return;
    batch.flushed = true;
    const sessionMap = pendingBatches.get(session);
    if (sessionMap?.get(requiresFs) === batch) {
      sessionMap.delete(requiresFs);
    }
    const active = batch.items.filter((item) => !item.cancelled);
    if (active.length === 0) return;
    const replayIndividually = Effect.forEach(
      active,
      (item) =>
        item.cancelled
          ? Effect.void
          : mintSingle(environmentId, { resource: item.resource }).pipe(
              Effect.exit,
              Effect.flatMap((exit) => Deferred.done(item.deferred, exit)),
              Effect.asVoid,
            ),
      { concurrency: "unbounded", discard: true },
    );
    if (active.length === 1 || batchSupport.get(session) === false) {
      yield* replayIndividually;
      return;
    }
    if (batchSupport.get(session) === undefined) {
      const advertised = yield* session.initialConfig.pipe(
        Effect.map((config) => config.environment.capabilities.assetsBatchCreateUrls === true),
        Effect.orElseSucceed(() => false),
      );
      batchSupport.set(session, advertised);
      if (!advertised) {
        yield* replayIndividually;
        return;
      }
    }
    const exit = yield* requestInSession(session, WS_METHODS.assetsCreateUrls, {
      resources: active.map((item) => item.resource),
    }).pipe(getMintLimit(environmentId).withPermit, Effect.exit);
    if (Exit.isFailure(exit)) {
      if (Cause.hasInterruptsOnly(exit.cause)) return;
      if (isBatchUnsupportedCause(exit.cause)) {
        batchSupport.set(session, false);
        yield* replayIndividually;
        return;
      }
      yield* Effect.forEach(
        active,
        (item) => Deferred.done(item.deferred, Exit.failCause(exit.cause)),
        { discard: true },
      );
      return;
    }
    const results = exit.value.results;
    if (results.length !== active.length) {
      batchSupport.set(session, false);
      yield* replayIndividually;
      return;
    }
    yield* Effect.forEach(
      active,
      (item, index) => {
        const entry = results[index]!;
        return Deferred.done(
          item.deferred,
          entry._tag === "ok" ? Exit.succeed(entry.value) : Exit.fail(entry.error),
        );
      },
      { discard: true },
    );
  });

  const mint = Effect.fnUntraced(function* (
    environmentId: EnvironmentId,
    input: AssetCreateUrlInput,
  ) {
    const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
    const sessionOption = yield* SubscriptionRef.get(supervisor.session);
    if (Option.isNone(sessionOption)) {
      return yield* mintSingle(environmentId, input);
    }
    const session = sessionOption.value;
    if (
      !sessionHasRpcMethod(session, WS_METHODS.assetsCreateUrls) ||
      batchSupport.get(session) === false
    ) {
      return yield* mintSingle(environmentId, input);
    }
    const requiresFs = assetResourceRequiresFilesystemRead(input.resource);
    const deferred = yield* Deferred.make<AssetCreateUrlResult, AssetMintError>();
    const entry: PendingAssetMint = { resource: input.resource, deferred, cancelled: false };
    let sessionMap = pendingBatches.get(session);
    if (sessionMap === undefined) {
      sessionMap = new Map();
      pendingBatches.set(session, sessionMap);
    }
    let batch = sessionMap.get(requiresFs);
    if (batch === undefined || batch.flushed || batch.items.length >= ASSET_URL_BATCH_SIZE) {
      const flushNow = Deferred.makeUnsafe<void>();
      batch = { items: [entry], flushNow, activeCount: 1, flushed: false, fiber: undefined };
      sessionMap.set(requiresFs, batch);
      const scheduledBatch = batch;
      scheduledBatch.fiber = yield* Effect.raceFirst(
        Effect.yieldNow,
        Deferred.await(flushNow),
      ).pipe(
        Effect.andThen(flushBatch(session, requiresFs, scheduledBatch, environmentId)),
        Effect.forkDetach,
      );
    } else {
      batch.items.push(entry);
      batch.activeCount += 1;
      if (batch.items.length >= ASSET_URL_BATCH_SIZE) {
        Deferred.doneUnsafe(batch.flushNow, Exit.void);
      }
    }
    const ownerBatch = batch;
    return yield* Deferred.await(deferred).pipe(
      Effect.onInterrupt(() =>
        Effect.suspend(() => {
          if (entry.cancelled) return Effect.void;
          entry.cancelled = true;
          ownerBatch.activeCount -= 1;
          if (ownerBatch.activeCount > 0) return Effect.void;
          if (!ownerBatch.flushed) {
            ownerBatch.flushed = true;
            if (pendingBatches.get(session)?.get(requiresFs) === ownerBatch) {
              pendingBatches.get(session)?.delete(requiresFs);
            }
          }
          return ownerBatch.fiber !== undefined
            ? Effect.forkDetach(Fiber.interrupt(ownerBatch.fiber)).pipe(Effect.asVoid)
            : Effect.void;
        }),
      ),
    );
  });
  const execute = Effect.fn("assets.createUrl", { attributes: routineSpan })(function* (
    input: AssetCreateUrlInput,
  ) {
    const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
    const result = yield* mint(supervisor.target.environmentId, input).pipe(Effect.result);
    if (Result.isSuccess(result)) return result.success;
    const error = result.failure;
    const resource = input.resource;
    const prepared = yield* SubscriptionRef.get(supervisor.prepared);
    if (Option.isSome(prepared) && prepared.value.transport === "noise") return yield* error;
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
      .run(local.environmentId, mint(local.environmentId, input))
      .pipe(Effect.catchCause((cause) => Effect.failCause(Cause.map(cause, () => error))));
    return { ...asset, relativeUrl: new URL(asset.relativeUrl, local.httpBaseUrl).href };
  });
  const createUrl = createEnvironmentQueryAtomFamily(runtime, {
    label: "environment-data:assets:create-url",
    execute,
    // Each mint signs a new URL, so a remounted reader reuses its URL until renewal is due.
    staleTimeMs: ASSET_URL_REFRESH_INTERVAL_MS,
    idleTtlMs: ASSET_URL_IDLE_TTL_MS,
    refreshIntervalMs: ASSET_URL_REFRESH_INTERVAL_MS,
    refreshTrigger: ({ environmentId, input }) =>
      remoteMediaFallbackSignal && input.resource._tag === "media-file" && !input.resource.hostOnly
        ? remoteMediaFallbackSignal(environmentId)
        : undefined,
  });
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
 * The resource a project's icon URL is minted for. Refreshing the `createUrl` query for it makes
 * the server resolve the icon again instead of serving a cached answer.
 */
export function projectFaviconResource(
  cwd: string,
  path: string | null | undefined,
  projectId?: ProjectId,
) {
  return {
    _tag: "project-favicon" as const,
    cwd,
    ...(path ? { path } : {}),
    ...(projectId === undefined ? {} : { projectId }),
  };
}

export function createProjectFaviconUrlAtomFamily(input: {
  readonly imageCache?: ProjectFaviconCache;
  readonly createUrl: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: { readonly resource: AssetResource };
  }) => Atom.Atom<AsyncResult.AsyncResult<AssetCreateUrlResult, unknown>>;
  readonly preparedConnection: (environmentId: EnvironmentId) => Atom.Atom<
    Option.Option<{
      readonly httpBaseUrl: string;
      readonly mediaOrigins?: { readonly asset: string };
      readonly bridgeAuth?: { readonly assetBaseUrl?: string };
    }>
  >;
  readonly projectClones?: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<ReadonlyArray<ProjectCloneSnapshot>>;
}) {
  const decodeKey = Schema.decodeUnknownSync(
    Schema.Union([
      Schema.Tuple([EnvironmentId, Schema.String, Schema.NullOr(Schema.String)]),
      Schema.Tuple([EnvironmentId, Schema.String, Schema.NullOr(Schema.String), ProjectId]),
    ]),
  );
  const projectClones = input.projectClones;
  const family = Atom.family((key: string) => {
    const [environmentId, cwd, path, projectId] = decodeKey(JSON.parse(key));
    const query = input.createUrl({
      environmentId,
      input: { resource: projectFaviconResource(cwd, path, projectId) },
    });
    // A cloned project exists before its files do, and the server reports its
    // icon missing until the clone lands. Ask again whenever the clone's phase
    // changes: the first list a client sees may already say done.
    const request = projectClones
      ? query.pipe(
          Atom.makeRefreshOnSignal(
            Atom.make(
              (get) =>
                get(projectClones(environmentId)).find((clone) => clone.destinationPath === cwd)
                  ?.phase ?? null,
            ),
          ),
        )
      : query;
    const resolvedUrl = Atom.make((get): string | null => {
      const result = get(request);
      const connection = get(input.preparedConnection(environmentId));
      const state = assetUrlStateFromResult(
        result,
        Option.isSome(connection)
          ? (connection.value.bridgeAuth?.assetBaseUrl ?? connection.value.httpBaseUrl)
          : null,
        Option.isSome(connection) ? connection.value.mediaOrigins?.asset : undefined,
      );
      return state._tag === "Success" ? state.url : Option.getOrNull(get.self<string | null>());
    }).pipe(Atom.setIdleTTL(ASSET_URL_IDLE_TTL_MS));
    const cache = input.imageCache;
    if (!cache) return resolvedUrl;

    const target = { environmentId, cwd, faviconPath: path, projectId };
    const image = Atom.make((get) => {
      get(request);
      const url = get(resolvedUrl);
      return Effect.promise((signal) => cache.resolve(target, url, signal));
    }).pipe(Atom.setIdleTTL(ASSET_URL_IDLE_TTL_MS));

    return Atom.make((get): string | null => {
      const result = get(image);
      if (isProjectFaviconFallbackUrl(get(resolvedUrl))) return null;
      return AsyncResult.getOrElse(result, () => cache.peek(target));
    }).pipe(Atom.setIdleTTL(ASSET_URL_IDLE_TTL_MS));
  });
  return (target: ProjectFaviconTarget) =>
    family(
      getProjectFaviconResourceKey(
        target.environmentId,
        target.cwd,
        target.faviconPath,
        target.projectId,
      ),
    );
}
