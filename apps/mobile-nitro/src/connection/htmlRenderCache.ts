import {
  createHtmlRenderCache,
  createHtmlRenderLoader,
  type HtmlRenderLoader,
} from "@t3tools/client-runtime/html-render-cache";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { hashQueryKey } from "./queryCache.ts";

const DEFAULT_MAX_ENTRIES_PER_ENVIRONMENT = 48;
const DEFAULT_MAX_BYTES_PER_ENVIRONMENT = 32 * 1024 * 1024;

const ManifestEntry = Schema.Struct({
  attachmentId: Schema.String,
  bytes: Schema.Number,
  updatedAt: Schema.Number,
});
type ManifestEntry = typeof ManifestEntry.Type;

const Manifest = Schema.Array(ManifestEntry);
const decodeManifest = Schema.decodeUnknownOption(Schema.fromJsonString(Manifest));
const encodeManifest = Schema.encodeSync(Schema.fromJsonString(Manifest));

export const htmlRenderCacheDir = (environmentId: EnvironmentId) =>
  `${encodeURIComponent(environmentId)}/html-renders`;

export const htmlRenderDocumentPath = (environmentId: EnvironmentId, attachmentId: string) =>
  `${htmlRenderCacheDir(environmentId)}/${hashQueryKey(attachmentId)}.html`;

const htmlRenderManifestPath = (environmentId: EnvironmentId) =>
  `${htmlRenderCacheDir(environmentId)}/index.json`;

export interface NitroHtmlRenderBackend {
  readonly readFile: (path: string) => Promise<string | undefined>;
  readonly writeFile: (path: string, contents: string) => Promise<void>;
  readonly removeFiles: (path: string) => Promise<void>;
  readonly load?: HtmlRenderLoader;
  readonly now?: () => number;
  readonly maxEntriesPerEnvironment?: number;
  readonly maxBytesPerEnvironment?: number;
}

export function createNitroHtmlRenderCacheStore(backend: NitroHtmlRenderBackend) {
  const maxEntries = backend.maxEntriesPerEnvironment ?? DEFAULT_MAX_ENTRIES_PER_ENVIRONMENT;
  const maxBytes = backend.maxBytesPerEnvironment ?? DEFAULT_MAX_BYTES_PER_ENVIRONMENT;
  const manifestLocks = new Map<EnvironmentId, Promise<void>>();

  const withManifestLock = <A>(
    environmentId: EnvironmentId,
    operation: () => Promise<A>,
  ): Promise<A> => {
    const previous = manifestLocks.get(environmentId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(operation);
    const settled = next.then(
      () => undefined,
      () => undefined,
    );
    manifestLocks.set(environmentId, settled);
    void settled.then(() => {
      if (manifestLocks.get(environmentId) === settled) {
        manifestLocks.delete(environmentId);
      }
    });
    return next;
  };

  const readManifest = async (environmentId: EnvironmentId): Promise<Array<ManifestEntry>> => {
    const raw = await backend
      .readFile(htmlRenderManifestPath(environmentId))
      .catch(() => undefined);
    if (raw === undefined) return [];
    const decoded = decodeManifest(raw);
    return Option.isSome(decoded) ? [...decoded.value] : [];
  };

  const cache = createHtmlRenderCache({
    storage: {
      get: async ({ environmentId, attachmentId }) => {
        const entries = await readManifest(environmentId);
        if (!entries.some((entry) => entry.attachmentId === attachmentId)) {
          return null;
        }
        const html = await backend
          .readFile(htmlRenderDocumentPath(environmentId, attachmentId))
          .catch(() => undefined);
        return html ?? null;
      },
      put: ({ environmentId, attachmentId }, html, bytes, updatedAt) =>
        withManifestLock(environmentId, async () => {
          await backend.writeFile(htmlRenderDocumentPath(environmentId, attachmentId), html);
          const existing = await readManifest(environmentId);
          const next = [
            { attachmentId, bytes, updatedAt },
            ...existing.filter((entry) => entry.attachmentId !== attachmentId),
          ].toSorted((left, right) => right.updatedAt - left.updatedAt);

          const kept: Array<ManifestEntry> = [];
          const evicted: Array<ManifestEntry> = [];
          let totalBytes = 0;
          for (const entry of next) {
            if (kept.length < maxEntries && totalBytes + entry.bytes <= maxBytes) {
              kept.push(entry);
              totalBytes += entry.bytes;
            } else {
              evicted.push(entry);
            }
          }
          await backend.writeFile(htmlRenderManifestPath(environmentId), encodeManifest(kept));
          await Promise.all(
            evicted.map((entry) =>
              backend
                .removeFiles(htmlRenderDocumentPath(environmentId, entry.attachmentId))
                .catch(() => undefined),
            ),
          );
        }),
      clearEnvironment: (environmentId) =>
        withManifestLock(environmentId, async () => {
          await backend.removeFiles(htmlRenderCacheDir(environmentId)).catch(() => undefined);
        }),
    },
    load: backend.load ?? createHtmlRenderLoader(),
    ...(backend.now === undefined ? {} : { now: backend.now }),
  });

  return {
    cache,
    clearEnvironment: (environmentId: EnvironmentId) => cache.clearEnvironment(environmentId),
  };
}
