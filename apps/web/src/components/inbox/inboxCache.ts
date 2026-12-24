import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { persistQuery } from "@t3tools/client-runtime/state/query-persistence";
import { createRuntimeCommand, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthSourceControlWriteScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { InboxListResult } from "@t3tools/contracts/inbox";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { useContext, useEffect, useEffectEvent, useRef } from "react";

import { connectionAtomRuntime } from "~/connection/runtime";
import { useEnvironments } from "~/state/environments";
import { readEnvironmentScopeDenied } from "~/state/session";
import type { InboxItem } from "./inbox";
import {
  payloadSize,
  PREVIEW_BYTES,
  type Preview,
  type PreviewEntry,
  sealPreviews,
  SealedPreviews,
  unsealPreviews,
} from "./inboxPreviewStorage";

const List = Schema.Struct({
  environmentId: EnvironmentId,
  ownIssues: Schema.Boolean,
  ownPullRequests: Schema.Boolean,
  pages: Schema.NonEmptyArray(InboxListResult),
});
type List = typeof List.Type;
interface Snapshot extends List {
  savePreviews: boolean;
  previews: ReadonlyMap<string, PreviewEntry & { bytes: number }>;
}
type Pages = ReadonlyArray<readonly [EnvironmentId, InboxListResult]>;

const storage = persistQuery(Schema.NullOr(List));
const encrypted = persistQuery(Schema.NullOr(SealedPreviews));
const listKey = "github-inbox-v1";
const previewKey = "github-inbox-previews-v2";

function scopeOf(list: List) {
  const { viewer, accountId } = list.pages[0];
  return JSON.stringify([
    list.environmentId,
    viewer,
    accountId,
    list.ownIssues,
    list.ownPullRequests,
  ]);
}

function hydrate(entries: readonly PreviewEntry[]) {
  return new Map(entries.map((entry) => [entry.key, { ...entry, bytes: payloadSize(entry) + 1 }]));
}

const load = createRuntimeCommand(connectionAtomRuntime, {
  label: "inbox:load-offline",
  execute: Effect.fnUntraced(function* ({
    id,
    savePreviews,
  }: {
    id: EnvironmentId;
    savePreviews: boolean;
  }) {
    const list = Option.getOrNull(yield* storage.load(id, listKey));
    if (
      !list ||
      list.environmentId !== id ||
      list.pages.some((page) => !sameAccount(page, list.pages[0]))
    ) {
      // Drop legacy snapshots that could contain unencrypted excerpts.
      yield* storage.save(id, listKey, null);
      yield* encrypted.save(id, previewKey, null);
      return null;
    }
    const sealed = savePreviews ? Option.getOrNull(yield* encrypted.load(id, previewKey)) : null;
    if (!savePreviews) yield* encrypted.save(id, previewKey, null);
    const entries = sealed
      ? yield* Effect.tryPromise({
          try: () => unsealPreviews(scopeOf(list), sealed),
          catch: () => "preview-unavailable" as const,
        }).pipe(Effect.orElseSucceed(() => []))
      : [];
    return { ...list, savePreviews, previews: hydrate(entries) };
  }),
});

// Serializing by environment orders an opt-out or account switch after in-flight writes.
interface WriteInput {
  id: EnvironmentId;
  value: Snapshot | null;
  listChanged: boolean;
  previewsChanged: boolean;
}

const save = createRuntimeCommand(connectionAtomRuntime, {
  label: "inbox:save-offline",
  concurrency: { mode: "serial", key: ({ id }: WriteInput) => id },
  execute: Effect.fnUntraced(function* ({ id, value, listChanged, previewsChanged }: WriteInput) {
    if (listChanged) {
      const list = value && {
        environmentId: id,
        ownIssues: value.ownIssues,
        ownPullRequests: value.ownPullRequests,
        pages: value.pages,
      };
      yield* storage.save(id, listKey, list);
    }
    if (previewsChanged) {
      const sealed = value?.savePreviews
        ? yield* Effect.tryPromise({
            try: () =>
              sealPreviews(
                scopeOf(value),
                [...value.previews.values()].map(({ key, version, preview }) => ({
                  key,
                  version,
                  preview,
                })),
              ),
            catch: () => "preview-unavailable" as const,
          }).pipe(Effect.orElseSucceed(() => null))
        : null;
      yield* encrypted.save(id, previewKey, sealed);
    }
  }),
});

export const snapshots = Atom.make<ReadonlyMap<EnvironmentId, Snapshot | null>>(new Map()).pipe(
  Atom.setIdleTTL(0),
);

// Preview downloads should not rerender every inbox consumer.
export const pages = Atom.make((get) => {
  const lists = new Map<EnvironmentId, List | null>();
  for (const [id, value] of get(snapshots)) {
    lists.set(
      id,
      value && {
        environmentId: id,
        ownIssues: value.ownIssues,
        ownPullRequests: value.ownPullRequests,
        pages: value.pages,
      },
    );
  }
  return lists;
});

function replace(registry: AtomRegistry.AtomRegistry, id: EnvironmentId, value: Snapshot | null) {
  const previous = registry.get(snapshots).get(id);
  if (previous === value) return;
  registry.update(snapshots, (current) => new Map(current).set(id, value));
  const listChanged = previous?.pages !== value?.pages || !value;
  const previewsChanged =
    !value ||
    previous?.savePreviews !== value.savePreviews ||
    (value.savePreviews && previous?.previews !== value.previews);
  if (listChanged || previewsChanged)
    void runAtomCommand(
      registry,
      save,
      { id, value, listChanged, previewsChanged },
      { reportFailure: false },
    );
}

function sameAccount(
  a: Pick<InboxListResult, "accountId" | "viewer">,
  b: Pick<InboxListResult, "accountId" | "viewer">,
) {
  return a.accountId === b.accountId && a.viewer === b.viewer;
}

export function previewKeyOf(item: InboxItem) {
  return JSON.stringify([item.projectId, item.host, item.type, item.id]);
}

export function previewVersion(item: InboxItem) {
  return JSON.stringify([
    item.updatedAt,
    item.baseOid,
    item.headOid,
    item.lastCommitAt,
    item.lastCommentAt,
  ]);
}

export function savedPreview(snapshot: Snapshot | null | undefined, item: InboxItem) {
  if (
    !snapshot ||
    item.environmentId !== snapshot.environmentId ||
    !sameAccount(snapshot.pages[0], item)
  )
    return;
  return snapshot.previews.get(previewKeyOf(item));
}

export function savePreview(
  registry: AtomRegistry.AtomRegistry,
  item: InboxItem,
  preview: Preview,
  protectedEntries: ReadonlySet<string>,
) {
  const snapshot = registry.get(snapshots).get(item.environmentId);
  if (!snapshot || !sameAccount(snapshot.pages[0], item)) return;
  const key = previewKeyOf(item);
  const entry = { key, version: previewVersion(item), preview };
  const next = { ...entry, bytes: payloadSize(entry) + 1 };
  const previews = new Map(snapshot.previews);
  previews.delete(key);
  let bytes = next.bytes + 2;
  for (const existing of previews.values()) bytes += existing.bytes;
  for (const existing of previews.values()) {
    if (bytes <= PREVIEW_BYTES) break;
    if (protectedEntries.has(existing.key)) continue;
    previews.delete(existing.key);
    bytes -= existing.bytes;
  }
  if (bytes > PREVIEW_BYTES) return;
  previews.set(key, next);
  replace(registry, item.environmentId, { ...snapshot, previews });
}

interface CacheOptions {
  enabled: boolean;
  savePreviews: boolean;
  ownIssues: boolean;
  ownPullRequests: boolean;
  pending: boolean;
  accessLost: ReadonlySet<EnvironmentId>;
}

const lostAccess = (reason: InboxListResult["stale"]) =>
  reason === "account-changed" || reason === "denied" || reason === "unavailable";

function mergePages(incoming: readonly InboxListResult[], previous: Snapshot | null) {
  const result: InboxListResult[] = [];
  let remaining = 4_000_000;
  for (let index = 0; index < Math.max(incoming.length, previous?.pages.length ?? 0); index++) {
    const page = incoming[index];
    const next = page && !page.partial && !page.stale ? page : previous?.pages[index];
    if (!next) break;
    remaining -= payloadSize(next) + 1;
    if (remaining < 0) break;
    result.push(next);
    if (!next.hasMore) break;
  }
  const [first, ...rest] = result;
  return first ? ([first, ...rest] as const) : null;
}

export function useSavedInboxPages(live: Pages, options: CacheOptions): Pages {
  const { enabled, savePreviews, ownIssues, ownPullRequests, pending, accessLost } = options;
  const registry = useContext(RegistryContext);
  const saved = useAtomValue(pages);
  const wasEnabled = useRef(enabled);
  const { environments, isReady } = useEnvironments();
  const ids = environments.map(({ environmentId }) => environmentId);
  const scope = JSON.stringify(ids);
  const restore = useEffectEvent(async (target: AtomRegistry.AtomRegistry, signal: AbortSignal) => {
    for (const id of ids) {
      if (signal.aborted) return;
      if (target.get(snapshots).has(id)) continue;
      const result = await runAtomCommand(
        target,
        load,
        { id, savePreviews },
        { signal, reportFailure: false },
      );
      if (signal.aborted) return;
      const snapshot = result._tag === "Success" ? result.value : null;
      target.update(snapshots, (current) =>
        current.has(id) ? current : new Map(current).set(id, snapshot),
      );
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Restore only registered environments after the local catalog opens.
  useEffect(() => {
    if (!enabled || !isReady || scope === "[]") return;
    const controller = new AbortController();
    void restore(registry, controller.signal);
    return () => controller.abort();
  }, [enabled, isReady, scope, registry]);

  const incoming = new Map<EnvironmentId, InboxListResult[]>();
  const blocked = new Set(accessLost);
  for (const [id, page] of live) {
    const current = incoming.get(id);
    if (current) current.push(page);
    else incoming.set(id, [page]);
    if (lostAccess(page.stale) || lostAccess(page.partial?.notifications)) blocked.add(id);
  }
  for (const { environmentId: id, connection, entry, serverConfig } of environments) {
    if (
      !entry.enabled ||
      connection.phase === "error" ||
      connection.phase === "unsupported" ||
      connection.awaitingApproval ||
      (serverConfig && !serverConfig.environment.capabilities.githubInbox) ||
      (connection.phase === "connected" &&
        readEnvironmentScopeDenied(id, AuthSourceControlWriteScope))
    )
      blocked.add(id);
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Persist complete pages and purge after explicit loss of access or opt-out.
  useEffect(() => {
    if (!isReady) return;
    const optingOut = wasEnabled.current && !enabled;
    wasEnabled.current = enabled;
    for (const id of saved.keys()) {
      if (!ids.includes(id)) {
        registry.update(snapshots, (current) => {
          const next = new Map(current);
          next.delete(id);
          return next;
        });
      }
    }
    for (const id of ids) {
      const previous = registry.get(snapshots).get(id);
      if (!enabled || blocked.has(id)) {
        if (previous || optingOut) replace(registry, id, null);
        continue;
      }
      if (previous === undefined) continue;
      if (previous && previous.savePreviews !== savePreviews) {
        replace(registry, id, { ...previous, savePreviews });
      }
      const updates = incoming.get(id);
      if (!updates?.length) continue;
      const same =
        previous &&
        updates.every((page) => sameAccount(previous.pages[0], page)) &&
        ownIssues === previous.ownIssues &&
        ownPullRequests === previous.ownPullRequests;
      if (pending) {
        if (previous && !same) replace(registry, id, null);
        continue;
      }
      if (same && updates.every((page, index) => Equal.equals(previous.pages[index], page)))
        continue;
      const merged = mergePages(updates, same ? previous : null);
      if (same && Equal.equals(previous.pages, merged)) continue;
      replace(
        registry,
        id,
        merged && {
          environmentId: id,
          ownIssues,
          ownPullRequests,
          pages: merged,
          savePreviews,
          previews: same ? previous.previews : new Map(),
        },
      );
    }
  }, [
    enabled,
    blocked,
    ids,
    incoming,
    saved,
    registry,
    pending,
    isReady,
    ownIssues,
    ownPullRequests,
    savePreviews,
  ]);

  if (!enabled || !isReady) return [];
  const result: Array<readonly [EnvironmentId, InboxListResult]> = [];
  for (const id of ids) {
    const snapshot = saved.get(id);
    const current = incoming.get(id)?.[0];
    if (!snapshot || blocked.has(id) || (current && !sameAccount(snapshot.pages[0], current)))
      continue;
    if (snapshot.ownIssues !== ownIssues || snapshot.ownPullRequests !== ownPullRequests) continue;
    for (const page of snapshot.pages) result.push([id, page]);
  }
  return result;
}
