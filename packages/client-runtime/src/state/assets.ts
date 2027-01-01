import { AuthFilesystemReadScope, sessionGrantsScope } from "@t3tools/contracts/auth";
import { nativeAppLinkTargets, type AppLinkContext } from "../appLinks.ts";
import { createEnvironmentSessionAtoms } from "./session.ts";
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

const ASSET_URL_REFRESH_INTERVAL_MS = 30 * 60_000;
const ASSET_URL_IDLE_TTL_MS = 60 * 60_000;

// Family keys are built here from typed values. Re-decoding them against the wire schema would
// throw in render on a resource the server is the one to reject, such as an over-long path.
function parseAssetCollectionKey(key: string) {
  return JSON.parse(key) as readonly [EnvironmentId, ReadonlyArray<AssetResource>];
}

function appendAssetRevision(
  url: string,
  revision: string | null,
  kind: "file" | "workspace" = "file",
): string {
  if (revision === null) return url;
  const hashIndex = url.indexOf("#");
  const base = hashIndex === -1 ? url : url.slice(0, hashIndex);
  const hash = hashIndex === -1 ? "" : url.slice(hashIndex);
  const separator = base.includes("?") ? "&" : "?";
  return `${base}${separator}${kind}-revision=${encodeURIComponent(revision)}${hash}`;
}

export interface ShownWorkspaceAssetPreview {
  readonly key: string;
  readonly url: string;
  readonly expiresAt: number;
  /** Changes when the file's revision or an explicit refresh changes, not on URL-expiry re-signs. */
  readonly contentKey: string;
}

export interface WorkspaceAssetPreviewResult {
  readonly shown: ShownWorkspaceAssetPreview | null;
  readonly url: string | null;
  readonly expiresAt: number | null;
  readonly contentKey: string | null;
  readonly refused: boolean;
}

function formatWorkspaceAssetRevision(
  baseRevision: string | null,
  refreshRevision: number,
): string | null {
  if (refreshRevision <= 0) return baseRevision;
  if (baseRevision === null) return `refresh:${refreshRevision}`;
  return `${baseRevision}:refresh:${refreshRevision}`;
}

/**
 * Resolves the revisioned URL a workspace file viewer should show: waits for the first fresh grant
 * on open, keeps the shown preview across disconnects and unchanged re-signs, and clears on host refusal.
 */
export function resolveWorkspaceAssetPreview(input: {
  readonly shown: ShownWorkspaceAssetPreview | null;
  readonly key: string | null;
  readonly state: { readonly _tag: "Loading" | "Failure" } | ResolvedAssetUrl;
  readonly waiting: boolean;
  readonly refused: boolean;
  readonly requestRevision: string | null;
  readonly refreshRevision?: number;
}): WorkspaceAssetPreviewResult {
  const { key, state, waiting, refused, requestRevision } = input;
  if (key === null) {
    return { shown: null, url: null, expiresAt: null, contentKey: null, refused: false };
  }
  const kept = input.shown?.key === key ? input.shown : null;
  const refreshRevision = input.refreshRevision ?? 0;

  if (state._tag === "Success" && !waiting) {
    const baseRevision = state.fileRevision ?? requestRevision;
    const urlRevision = formatWorkspaceAssetRevision(baseRevision, refreshRevision);
    const url = appendAssetRevision(
      state.url,
      urlRevision,
      state.fileRevision !== undefined ? "file" : "workspace",
    );
    const contentKey = `${key}:${urlRevision ?? state.url}`;
    const nextShown =
      kept !== null &&
      kept.url === url &&
      kept.expiresAt === state.expiresAt &&
      kept.contentKey === contentKey
        ? kept
        : { key, url, expiresAt: state.expiresAt, contentKey };
    return {
      shown: nextShown,
      url: nextShown.url,
      expiresAt: nextShown.expiresAt,
      contentKey: nextShown.contentKey,
      refused: false,
    };
  }

  if (refused) {
    return { shown: null, url: null, expiresAt: null, contentKey: null, refused: true };
  }

  if (kept !== null) {
    return {
      shown: kept,
      url: kept.url,
      expiresAt: kept.expiresAt,
      contentKey: kept.contentKey,
      refused: false,
    };
  }

  return { shown: null, url: null, expiresAt: null, contentKey: null, refused: false };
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

export function assetUrlStateFromResult(
  result: AsyncResult.AsyncResult<AssetCreateUrlResult, unknown>,
  httpBaseUrl: string | null,
): AssetUrlState {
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

export function createAssetEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<
    EnvironmentRegistry.EnvironmentRegistry | AssetUrlMinter.AssetUrlMinter | R,
    E
  >,
  localMediaEnvironment?: Atom.Atom<{
    readonly environmentId: EnvironmentId;
    readonly httpBaseUrl: string;
  } | null>,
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
  const createUrl = createEnvironmentQueryAtomFamily(runtime, {
    label: "environment-data:assets:create-url",
    execute,
    // Each mint signs a new URL, so a remounted reader reuses its URL until renewal is due.
    staleTimeMs: ASSET_URL_REFRESH_INTERVAL_MS,
    idleTtlMs: ASSET_URL_IDLE_TTL_MS,
    refreshIntervalMs: ASSET_URL_REFRESH_INTERVAL_MS,
    refreshTrigger: ({ input }) =>
      input.resource._tag === "media-file" ? localMediaEnvironment : undefined,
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

  const session = createEnvironmentSessionAtoms(runtime);
  const emptyIcons: ReadonlyMap<string, string> = new Map();
  const noIcons = Atom.make(emptyIcons);
  const appIcons = Atom.family(
    ({
      environmentId,
      targets,
    }: {
      environmentId: EnvironmentId;
      targets: ReturnType<typeof nativeAppLinkTargets>;
    }) =>
      Atom.make((get) => {
        const os = get(session.initialConfigValueAtom(environmentId))?.environment.platform.os;
        if (os !== "darwin") return emptyIcons;
        const auth = get(session.sessionStateValueAtom(environmentId));
        if (!auth || !sessionGrantsScope(auth, AuthFilesystemReadScope)) return emptyIcons;
        const connection = get(session.preparedConnectionValueAtom(environmentId));
        if (Option.isNone(connection)) return emptyIcons;
        const icons = new Map<string, string>();
        for (const { href, path } of targets) {
          const resource = { _tag: "native-app-icon", app: { _tag: "app-path", path } } as const;
          const result = get(createUrl({ environmentId, input: { resource } }));
          const asset = assetUrlStateFromResult(result, connection.value.httpBaseUrl);
          if (asset._tag === "Success") icons.set(href, asset.url);
        }
        return icons;
      }).pipe(Atom.withLabel("markdown-app-icons")),
  );

  return {
    createUrl,
    appLinkIcons: (context: AppLinkContext | undefined, urls: Iterable<string>) => {
      if (!context) return noIcons;
      const targets = nativeAppLinkTargets(urls, context.cwd);
      return targets.length ? appIcons({ environmentId: context.environmentId, targets }) : noIcons;
    },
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
  /** Runs before an icon's first URL is minted. A cached image shows meanwhile. */
  readonly beforeMint?: Effect.Effect<void>;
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
        (input.beforeMint ?? Effect.void).pipe(
          Effect.andThen(ProjectFaviconUrls.ProjectFaviconUrls),
          Effect.map((urls) => urls.changes(target)),
        ),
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
