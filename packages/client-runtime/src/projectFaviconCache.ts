import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { mediaMimeType } from "@t3tools/shared/mediaPreview";
import {
  getProjectFaviconCacheKey,
  getProjectFaviconResourceKey,
  isProjectFaviconFallbackUrl,
} from "@t3tools/shared/projectFavicon";
import * as Base64 from "effect/encoding/Base64";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const PROJECT_FAVICON_THUMBNAIL_SIZE = 96;
export const PROJECT_FAVICON_MAX_DATA_URL_LENGTH = 32 * 1024;
const PROJECT_FAVICON_MAX_SOURCE_BYTES = 4 * 1024 * 1024;
export const PROJECT_FAVICON_CACHE_MAX_BYTES = 1024 * 1024;
export const PROJECT_FAVICON_CACHE_MAX_ENTRIES = 128;

export interface ProjectFaviconTarget {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly faviconPath?: string | null | undefined;
}

const ImageDataUrl = Schema.String.check(
  Schema.isMaxLength(PROJECT_FAVICON_MAX_DATA_URL_LENGTH),
  Schema.isPattern(
    /^data:image\/(?:png|jpeg|gif|webp|avif|svg\+xml|x-icon|vnd\.microsoft\.icon);base64,[A-Za-z0-9+/]+={0,2}$/,
  ),
);
const Entry = Schema.Struct({
  environmentId: EnvironmentId,
  cwd: Schema.String,
  faviconPath: Schema.NullOr(Schema.String),
  revision: Schema.String,
  dataUrl: ImageDataUrl,
});
export type ProjectFaviconEntry = typeof Entry.Type;
const decodeEntry = Schema.decodeUnknownOption(Entry);
const isImageDataUrl = Schema.is(ImageDataUrl);

function keyFor(target: ProjectFaviconTarget) {
  return getProjectFaviconResourceKey(target.environmentId, target.cwd, target.faviconPath);
}

export interface ProjectFaviconClearToken {
  readonly generation: number;
  readonly environmentRevision: number;
}

export interface ProjectFaviconStorage {
  readonly list: () => Promise<ReadonlyArray<unknown>>;
  readonly put: (
    key: string,
    entry: ProjectFaviconEntry,
    clearToken?: ProjectFaviconClearToken,
  ) => Promise<boolean | void>;
  readonly remove: (key: string, entry: ProjectFaviconEntry) => Promise<void>;
  readonly readClearToken?: (environmentId: EnvironmentId) => Promise<ProjectFaviconClearToken>;
  readonly clear?: (environmentId?: EnvironmentId) => Promise<void>;
  readonly subscribeClears?: (listener: (environmentId?: EnvironmentId) => void) => void;
}

async function readBounded(response: Response, maxBytes: number) {
  const declared = Number(response.headers.get("content-length"));
  if (declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  if (!response.body) {
    const bytes = new Uint8Array<ArrayBuffer>(await response.arrayBuffer());
    if (bytes.byteLength > maxBytes) return null;
    return bytes;
  }
  const reader = response.body.getReader();
  const chunks: Array<Uint8Array> = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) return null;
      chunks.push(value);
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  const bytes = new Uint8Array<ArrayBuffer>(new ArrayBuffer(total));
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/**
 * Larger bitmaps go through the platform downscaler; larger SVGs stay remote because rasterizing
 * them without intrinsic dimensions is unreliable.
 */
export function createProjectFaviconImageLoader(input: {
  readonly fetch?: typeof fetch;
  readonly downscale: (
    image: {
      readonly url: string;
      readonly mimeType: string;
      readonly bytes: Uint8Array<ArrayBuffer>;
    },
    signal: AbortSignal,
  ) => Promise<string>;
}) {
  const fetchImpl = input.fetch ?? globalThis.fetch;
  return async (url: string, signal: AbortSignal): Promise<string | null> => {
    const response = await fetchImpl(url, { signal });
    if (!response.ok) throw new Error(`Project icon request failed with ${response.status}.`);
    const contentType = response.headers
      .get("content-type")
      ?.split(";", 1)[0]
      ?.trim()
      .toLowerCase();
    const mimeType = contentType?.startsWith("image/") ? contentType : mediaMimeType(url);
    if (!mimeType) throw new Error("Project icon has no image type.");
    const bytes = await readBounded(response, PROJECT_FAVICON_MAX_SOURCE_BYTES);
    signal.throwIfAborted();
    if (!bytes) return null;
    const dataUrl = `data:${mimeType};base64,${Base64.encode(bytes)}`;
    if (isImageDataUrl(dataUrl)) return dataUrl;
    if (mimeType === "image/svg+xml") return null;
    return input.downscale({ url, mimeType, bytes }, signal);
  };
}

export function createProjectFaviconCache(input: {
  readonly storage: ProjectFaviconStorage;
  readonly load: (url: string, signal: AbortSignal) => Promise<string | null>;
}) {
  const entries = new Map<string, ProjectFaviconEntry>();
  const environmentRevisions = new Map<EnvironmentId, number>();
  const localEnvironmentRevisions = new Map<EnvironmentId, number>();
  const pendingClearEnvironments = new Map<EnvironmentId, number>();
  const keyRevisions = new Map<string, number>();
  const writes = new Map<string, Promise<void>>();
  let generation = 0;
  let localGeneration = 0;
  let pendingClearAll = 0;
  let hydration: Promise<void> | undefined;
  let clearing: Promise<void> | undefined;

  const setEntry = (key: string, entry: ProjectFaviconEntry) => {
    entries.delete(key);
    entries.set(key, entry);
  };

  const bumpRevisions = (environmentId?: EnvironmentId, local = false) => {
    if (environmentId === undefined) {
      generation += 1;
      if (local) localGeneration += 1;
      keyRevisions.clear();
    } else {
      environmentRevisions.set(environmentId, (environmentRevisions.get(environmentId) ?? 0) + 1);
      if (local) {
        localEnvironmentRevisions.set(
          environmentId,
          (localEnvironmentRevisions.get(environmentId) ?? 0) + 1,
        );
      }
    }
  };

  const persist = (key: string, operation: () => Promise<void>) => {
    const previous = writes.get(key) ?? Promise.resolve();
    const task: Promise<void> = previous
      .then(operation)
      .catch(() => {})
      .finally(() => {
        if (writes.get(key) === task) writes.delete(key);
      });
    writes.set(key, task);
  };

  const remove = (key: string) => {
    const entry = entries.get(key);
    if (!entry) return;
    entries.delete(key);
    persist(key, () => input.storage.remove(key, entry));
  };

  const takeEntries = (environmentId?: EnvironmentId) => {
    const removed: Array<[string, ProjectFaviconEntry]> = [];
    for (const [key, entry] of entries) {
      if (environmentId === undefined || entry.environmentId === environmentId) {
        entries.delete(key);
        removed.push([key, entry]);
      }
    }
    return removed;
  };

  const trim = () => {
    let bytes = 0;
    for (const entry of entries.values()) bytes += entry.dataUrl.length;
    while (
      entries.size > PROJECT_FAVICON_CACHE_MAX_ENTRIES ||
      bytes > PROJECT_FAVICON_CACHE_MAX_BYTES
    ) {
      const oldest = entries.entries().next().value;
      if (!oldest) break;
      bytes -= oldest[1].dataUrl.length;
      remove(oldest[0]);
    }
  };

  input.storage.subscribeClears?.((environmentId) => {
    bumpRevisions(environmentId, false);
    takeEntries(environmentId);
  });

  const hydrate = () =>
    (hydration ??= (async () => {
      const startGeneration = generation;
      const startRevisions = new Map(environmentRevisions);
      const startLocalGeneration = localGeneration;
      const startLocalRevisions = new Map(localEnvironmentRevisions);
      const records = await input.storage.list();
      const loaded = [...entries];
      for (const record of records) {
        const entry = decodeEntry(record);
        if (Option.isNone(entry)) continue;
        const { environmentId } = entry.value;
        const key = keyFor(entry.value);
        const pendingClear =
          pendingClearAll > 0 || (pendingClearEnvironments.get(environmentId) ?? 0) > 0;
        const invalidated =
          pendingClear ||
          generation !== startGeneration ||
          (environmentRevisions.get(environmentId) ?? 0) !==
            (startRevisions.get(environmentId) ?? 0);
        if (invalidated) {
          if (
            !input.storage.clear &&
            (pendingClear ||
              localGeneration !== startLocalGeneration ||
              (localEnvironmentRevisions.get(environmentId) ?? 0) !==
                (startLocalRevisions.get(environmentId) ?? 0))
          ) {
            persist(key, () => input.storage.remove(key, entry.value));
          }
          continue;
        }
        setEntry(key, entry.value);
      }
      // Icons loaded while storage was failing are newer than their saved copies.
      for (const [key, entry] of loaded) setEntry(key, entry);
      trim();
    })().catch(() => (hydration = undefined)));

  const peek = (target: ProjectFaviconTarget) => entries.get(keyFor(target))?.dataUrl ?? null;

  const resolve = async (
    target: ProjectFaviconTarget,
    url: string | null,
    signal: AbortSignal,
  ): Promise<string | null> => {
    while (clearing) {
      await clearing;
      if (signal.aborted) return peek(target);
    }
    const startGeneration = generation;
    const startRevision = environmentRevisions.get(target.environmentId) ?? 0;
    const isCleared = () =>
      startGeneration !== generation ||
      startRevision !== (environmentRevisions.get(target.environmentId) ?? 0);
    if (signal.aborted) return peek(target);
    if (url === null) {
      await hydrate();
      return isCleared() ? null : peek(target);
    }
    const key = keyFor(target);
    const startVersion = (keyRevisions.get(key) ?? 0) + 1;
    keyRevisions.set(key, startVersion);
    const isStale = () => signal.aborted || isCleared() || keyRevisions.get(key) !== startVersion;
    const staleResult = () => (isCleared() ? null : peek(target));
    await hydrate();
    if (isStale()) return staleResult();
    if (isProjectFaviconFallbackUrl(url)) {
      remove(key);
      return null;
    }
    const revision = getProjectFaviconCacheKey(target.environmentId, target.cwd, url);
    const cached = entries.get(key);
    if (cached) {
      setEntry(key, cached);
      if (cached.revision === revision) return cached.dataUrl;
    }
    let clearToken: ProjectFaviconClearToken | undefined;
    let canPersist = true;
    if (input.storage.readClearToken) {
      try {
        clearToken = await input.storage.readClearToken(target.environmentId);
      } catch {
        canPersist = false;
      }
      if (isStale()) return staleResult();
    }
    try {
      const dataUrl = await input.load(url, signal);
      if (isStale()) return staleResult();
      if (isImageDataUrl(dataUrl)) {
        const entry = {
          environmentId: target.environmentId,
          cwd: target.cwd,
          faviconPath: target.faviconPath || null,
          revision,
          dataUrl,
        };
        setEntry(key, entry);
        if (canPersist) {
          persist(key, async () => {
            const written = await input.storage.put(key, entry, clearToken);
            if (written === false && entries.get(key) === entry) entries.delete(key);
          });
        }
        trim();
        return dataUrl;
      }
      if (cached && entries.get(key) === cached) remove(key);
      return url;
    } catch {}
    if (isStale()) return staleResult();
    return peek(target) ?? url;
  };

  const flush = async () => {
    while (writes.size > 0) await Promise.all(writes.values());
  };

  // A download that started before the clear sees the revision change and is discarded;
  // one that starts during the clear waits for it, so it cannot repopulate storage.
  const clear = async (environmentId?: EnvironmentId) => {
    bumpRevisions(environmentId, true);
    if (environmentId === undefined) pendingClearAll += 1;
    else
      pendingClearEnvironments.set(
        environmentId,
        (pendingClearEnvironments.get(environmentId) ?? 0) + 1,
      );
    const evicted = takeEntries(environmentId);
    const previous = clearing;
    const task = (async () => {
      await previous;
      if (input.storage.clear) {
        await flush();
        await input.storage.clear(environmentId).catch(() => {});
        await hydration;
        takeEntries(environmentId);
      } else {
        for (const [key, entry] of evicted) {
          persist(key, () => input.storage.remove(key, entry));
        }
        await hydrate();
        for (const [key, entry] of takeEntries(environmentId)) {
          persist(key, () => input.storage.remove(key, entry));
        }
        await flush();
      }
    })().finally(() => {
      if (environmentId === undefined) pendingClearAll -= 1;
      else {
        const remaining = (pendingClearEnvironments.get(environmentId) ?? 1) - 1;
        if (remaining <= 0) pendingClearEnvironments.delete(environmentId);
        else pendingClearEnvironments.set(environmentId, remaining);
      }
      if (clearing === task) clearing = undefined;
    });
    clearing = task;
    await task;
  };

  return {
    hydrate,
    peek,
    resolve,
    clearEnvironment: (environmentId: EnvironmentId) => clear(environmentId),
    clearAll: () => clear(),
    flush,
  };
}

export type ProjectFaviconCache = ReturnType<typeof createProjectFaviconCache>;
