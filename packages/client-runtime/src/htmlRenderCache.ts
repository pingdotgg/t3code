import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { htmlRenderFileName, type HtmlRenderReference } from "@t3tools/shared/htmlRender";
import { htmlRenderFromToolItem } from "@t3tools/shared/toolOutput";
import * as Context from "effect/Context";

export const HTML_RENDER_CACHE_MAX_ENTRY_BYTES = 8 * 1024 * 1024;
export const HTML_RENDER_CACHE_MAX_BYTES = 64 * 1024 * 1024;
export const HTML_RENDER_CACHE_MAX_ENTRIES = 128;
const HTML_RENDER_MEMORY_MAX_ENTRIES = 16;
const HTML_RENDER_MEMORY_MAX_BYTES = 12 * 1024 * 1024;

export interface HtmlRenderCacheTarget {
  readonly environmentId: EnvironmentId;
  readonly attachmentId: string;
}

export interface HtmlRenderCacheStorage {
  readonly get: (target: HtmlRenderCacheTarget) => Promise<string | null>;
  readonly put: (
    target: HtmlRenderCacheTarget,
    html: string,
    bytes: number,
    updatedAt: number,
  ) => Promise<void>;
  readonly clearEnvironment: (environmentId: EnvironmentId) => Promise<void>;
  readonly clearAll?: () => Promise<void>;
}

export interface HtmlRenderLoadedDocument {
  readonly html: string;
  readonly bytes: number;
}

export type HtmlRenderLoader = (
  url: string,
  signal: AbortSignal,
) => Promise<HtmlRenderLoadedDocument | null>;

export function htmlRenderCacheKey(environmentId: EnvironmentId, attachmentId: string): string {
  return `${environmentId}:${attachmentId}`;
}

export function htmlRenderAssetResource(attachmentId: string, title = "") {
  return {
    _tag: "attachment" as const,
    attachmentId,
    fileName: htmlRenderFileName(title),
    mimeType: "text/html",
    disposition: "inline" as const,
  };
}

export function isValidCachedHtmlRender(html: string): boolean {
  return html.length > 0 && html.includes('id="t3-theme"');
}

function collectCompletedHtmlRenders(
  items: Iterable<OrchestrationV2TurnItem>,
  seen: Set<string>,
  out: HtmlRenderReference[],
): void {
  for (const item of items) {
    if (item.type !== "dynamic_tool" || item.status !== "completed") continue;
    const reference = htmlRenderFromToolItem(item);
    if (reference === undefined || seen.has(reference.attachmentId)) continue;
    seen.add(reference.attachmentId);
    out.push(reference);
  }
}

export function extractThreadHtmlRenders(projection: {
  readonly visibleTurnItems: ReadonlyArray<{ readonly item: OrchestrationV2TurnItem }>;
  readonly turnItems?: ReadonlyArray<OrchestrationV2TurnItem>;
}): ReadonlyArray<HtmlRenderReference> {
  const seen = new Set<string>();
  const ordered: HtmlRenderReference[] = [];
  collectCompletedHtmlRenders(
    projection.visibleTurnItems.map((row) => row.item),
    seen,
    ordered,
  );
  if (projection.turnItems !== undefined) {
    collectCompletedHtmlRenders(projection.turnItems, seen, ordered);
  }
  return ordered.reverse();
}

export function extractHistoryItemsHtmlRenders(
  items: ReadonlyArray<{ readonly item: OrchestrationV2TurnItem }>,
): ReadonlyArray<HtmlRenderReference> {
  return extractThreadHtmlRenders({ visibleTurnItems: items });
}

async function readBoundedBytes(response: Response, maxBytes: number): Promise<Uint8Array | null> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    return bytes.byteLength > maxBytes ? null : bytes;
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
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export function createHtmlRenderLoader(input?: {
  readonly fetch?: typeof fetch;
  readonly maxEntryBytes?: number;
}): HtmlRenderLoader {
  const maxEntryBytes = input?.maxEntryBytes ?? HTML_RENDER_CACHE_MAX_ENTRY_BYTES;
  const decoder = new TextDecoder();
  return async (url: string, signal: AbortSignal): Promise<HtmlRenderLoadedDocument | null> => {
    const fetchImpl = input?.fetch ?? globalThis.fetch;
    const response = await fetchImpl(url, { signal });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    const contentType = response.headers
      .get("content-type")
      ?.split(";", 1)[0]
      ?.trim()
      .toLowerCase();
    if (contentType !== "text/html") {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    const bytes = await readBoundedBytes(response, maxEntryBytes);
    signal.throwIfAborted();
    if (bytes === null) return null;
    const html = decoder.decode(bytes);
    if (!isValidCachedHtmlRender(html)) return null;
    return { html, bytes: bytes.byteLength };
  };
}

interface MemoryEntry {
  readonly environmentId: EnvironmentId;
  readonly html: string;
  readonly bytes: number;
}

interface InFlightFetch {
  readonly environmentId: EnvironmentId;
  readonly controller: AbortController;
  readonly promise: Promise<string | null>;
}

const utf8Encoder = new TextEncoder();

export function createHtmlRenderCache(input: {
  readonly storage: HtmlRenderCacheStorage;
  readonly load: HtmlRenderLoader;
  readonly now?: () => number;
  readonly maxMemoryEntries?: number;
  readonly maxMemoryBytes?: number;
}) {
  const now = input.now ?? Date.now;
  const maxMemoryEntries = input.maxMemoryEntries ?? HTML_RENDER_MEMORY_MAX_ENTRIES;
  const maxMemoryBytes = input.maxMemoryBytes ?? HTML_RENDER_MEMORY_MAX_BYTES;
  const memory = new Map<string, MemoryEntry>();
  const inFlightReads = new Map<string, Promise<string | null>>();
  const inFlightFetches = new Map<string, InFlightFetch>();
  const environmentRevisions = new Map<EnvironmentId, number>();
  const pendingWrites = new Set<Promise<void>>();
  let memoryBytes = 0;
  let generation = 0;
  let clearing: Promise<void> | undefined;

  const trackWrite = (operation: () => Promise<void>) => {
    const task: Promise<void> = operation()
      .catch(() => {})
      .finally(() => {
        pendingWrites.delete(task);
      });
    pendingWrites.add(task);
  };

  const deleteFromMemory = (key: string) => {
    const existing = memory.get(key);
    if (!existing) return;
    memoryBytes -= existing.bytes;
    memory.delete(key);
  };

  const touchMemory = (key: string): string | null => {
    const existing = memory.get(key);
    if (!existing) return null;
    memory.delete(key);
    memory.set(key, existing);
    return existing.html;
  };

  const rememberInMemory = (
    key: string,
    environmentId: EnvironmentId,
    html: string,
    bytes: number,
  ) => {
    deleteFromMemory(key);
    if (bytes > maxMemoryBytes || maxMemoryEntries <= 0) return;
    memory.set(key, { environmentId, html, bytes });
    memoryBytes += bytes;
    while (memory.size > maxMemoryEntries || memoryBytes > maxMemoryBytes) {
      const oldest = memory.entries().next().value;
      if (!oldest) break;
      memoryBytes -= oldest[1].bytes;
      memory.delete(oldest[0]);
    }
  };

  const isRevisionCurrent = (
    environmentId: EnvironmentId,
    startGeneration: number,
    startRevision: number,
  ) =>
    startGeneration === generation &&
    startRevision === (environmentRevisions.get(environmentId) ?? 0);

  const peek = (target: HtmlRenderCacheTarget): string | null =>
    memory.get(htmlRenderCacheKey(target.environmentId, target.attachmentId))?.html ?? null;

  const get = async (target: HtmlRenderCacheTarget): Promise<string | null> => {
    await clearing;
    const key = htmlRenderCacheKey(target.environmentId, target.attachmentId);
    const cached = touchMemory(key);
    if (cached !== null) return cached;
    const pending = inFlightReads.get(key);
    if (pending !== undefined) return pending;
    const startGeneration = generation;
    const startRevision = environmentRevisions.get(target.environmentId) ?? 0;
    let task: Promise<string | null> | undefined;
    const run = async (): Promise<string | null> => {
      try {
        const html = await input.storage.get(target);
        if (
          html === null ||
          !isValidCachedHtmlRender(html) ||
          !isRevisionCurrent(target.environmentId, startGeneration, startRevision)
        ) {
          return null;
        }
        rememberInMemory(key, target.environmentId, html, utf8Encoder.encode(html).byteLength);
        return html;
      } catch {
        return null;
      } finally {
        if (task !== undefined && inFlightReads.get(key) === task) {
          inFlightReads.delete(key);
        }
      }
    };
    task = run();
    inFlightReads.set(key, task);
    return task;
  };

  const cacheFromUrl = async (
    target: HtmlRenderCacheTarget,
    url: string,
  ): Promise<string | null> => {
    await clearing;
    const key = htmlRenderCacheKey(target.environmentId, target.attachmentId);
    const cached = touchMemory(key);
    if (cached !== null) return cached;
    const pending = inFlightFetches.get(key);
    if (pending !== undefined) return pending.promise;
    const controller = new AbortController();
    const startGeneration = generation;
    const startRevision = environmentRevisions.get(target.environmentId) ?? 0;
    let promise: Promise<string | null> | undefined;
    const run = async (): Promise<string | null> => {
      try {
        const loaded = await input.load(url, controller.signal);
        if (
          loaded === null ||
          !isValidCachedHtmlRender(loaded.html) ||
          controller.signal.aborted ||
          !isRevisionCurrent(target.environmentId, startGeneration, startRevision)
        ) {
          return null;
        }
        rememberInMemory(key, target.environmentId, loaded.html, loaded.bytes);
        trackWrite(() => input.storage.put(target, loaded.html, loaded.bytes, now()));
        return loaded.html;
      } catch {
        return null;
      } finally {
        if (promise !== undefined && inFlightFetches.get(key)?.promise === promise) {
          inFlightFetches.delete(key);
        }
      }
    };
    promise = run();
    inFlightFetches.set(key, {
      environmentId: target.environmentId,
      controller,
      promise,
    });
    return promise;
  };

  const flush = async () => {
    while (pendingWrites.size > 0) {
      await Promise.all(pendingWrites);
    }
  };

  const clear = async (environmentId?: EnvironmentId) => {
    if (environmentId === undefined) {
      generation += 1;
    } else {
      environmentRevisions.set(environmentId, (environmentRevisions.get(environmentId) ?? 0) + 1);
    }
    for (const [key, entry] of memory) {
      if (environmentId === undefined || entry.environmentId === environmentId) {
        deleteFromMemory(key);
      }
    }
    for (const [key, entry] of inFlightFetches) {
      if (environmentId === undefined || entry.environmentId === environmentId) {
        entry.controller.abort();
        inFlightFetches.delete(key);
      }
    }
    for (const key of inFlightReads.keys()) {
      if (environmentId === undefined || key.startsWith(`${environmentId}:`)) {
        inFlightReads.delete(key);
      }
    }
    const previous = clearing;
    let task: Promise<void> | undefined;
    const run = async () => {
      try {
        await previous;
        await flush();
        if (environmentId !== undefined) {
          await input.storage.clearEnvironment(environmentId).catch(() => {});
        } else if (input.storage.clearAll) {
          await input.storage.clearAll().catch(() => {});
        }
      } finally {
        if (task !== undefined && clearing === task) clearing = undefined;
      }
    };
    task = run();
    clearing = task;
    await task;
  };

  return {
    peek,
    get,
    cacheFromUrl,
    clearEnvironment: (environmentId: EnvironmentId) => clear(environmentId),
    clearAll: () => clear(),
    flush,
  };
}

export type HtmlRenderCache = ReturnType<typeof createHtmlRenderCache>;

export class HtmlRenderCacheService extends Context.Reference<HtmlRenderCache | null>(
  "@t3tools/client-runtime/HtmlRenderCacheService",
  { defaultValue: () => null },
) {}
