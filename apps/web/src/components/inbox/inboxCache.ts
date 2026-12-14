import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { persistQuery } from "@t3tools/client-runtime/state/query-persistence";
import { createRuntimeCommand, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthSourceControlWriteScope, EnvironmentId, InboxListResult } from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Atom, type AtomRegistry } from "effect/reactivity";
import { useContext, useEffect, useEffectEvent, useRef } from "react";

import { connectionAtomRuntime } from "~/connection/runtime";
import { useEnvironments } from "~/state/environments";
import { readEnvironmentScopeDenied } from "~/state/session";
import type { InboxItem } from "./inbox";

export const PREVIEW_LIMIT = 16;

const Preview = Schema.Struct({
  body: Schema.optional(Schema.String),
  patch: Schema.optional(Schema.String),
  partial: Schema.Boolean,
  comments: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      author: Schema.String,
      body: Schema.String,
      createdAt: Schema.String,
      path: Schema.NullOr(Schema.String),
    }),
  ),
});
export type Preview = typeof Preview.Type;

const Snapshot = Schema.Struct({
  environmentId: EnvironmentId,
  ownIssues: Schema.Boolean,
  ownPullRequests: Schema.Boolean,
  page: InboxListResult,
  previews: Schema.Array(
    Schema.Struct({ key: Schema.String, version: Schema.String, preview: Preview }),
  ),
});
type Snapshot = typeof Snapshot.Type;
type Pages = ReadonlyArray<readonly [EnvironmentId, InboxListResult]>;

const storage = persistQuery(Schema.NullOr(Snapshot));
const cacheKey = "github-inbox-v1";
const load = createRuntimeCommand(connectionAtomRuntime, {
  label: "inbox:load-offline",
  execute: (id: EnvironmentId) => storage.load(id, cacheKey),
});

// Use the environment's existing bounded IndexedDB query store. Serializing per
// environment ensures an opt-out or account switch always follows in-flight writes.
const save = createRuntimeCommand(connectionAtomRuntime, {
  label: "inbox:save-offline",
  concurrency: { mode: "serial", key: ({ id }) => id },
  execute: ({ id, value }: { id: EnvironmentId; value: Snapshot | null }) =>
    storage.save(id, cacheKey, value),
});

export const snapshots = Atom.make<ReadonlyMap<EnvironmentId, Snapshot | null>>(new Map()).pipe(
  Atom.setIdleTTL(0),
);

// Preview downloads should not rerender every inbox consumer.
export const pages = Atom.make(
  (get) =>
    new Map(
      Array.from(
        get(snapshots),
        ([id, value]) =>
          [
            id,
            value && {
              page: value.page,
              ownIssues: value.ownIssues,
              ownPullRequests: value.ownPullRequests,
            },
          ] as const,
      ),
    ),
);

function replace(registry: AtomRegistry.AtomRegistry, id: EnvironmentId, value: Snapshot | null) {
  if (registry.get(snapshots).get(id) === value) return;
  registry.update(snapshots, (current) => new Map(current).set(id, value));
  void runAtomCommand(registry, save, { id, value }, { reportFailure: false });
}

function sameAccount(
  a: Pick<InboxListResult, "accountId" | "viewer">,
  b: Pick<InboxListResult, "accountId" | "viewer">,
) {
  return a.accountId === b.accountId && a.viewer === b.viewer;
}

function keyOf(item: InboxItem) {
  return JSON.stringify([item.projectId, item.host, item.type, item.id]);
}

export function previewVersion(item: InboxItem) {
  return JSON.stringify([item.updatedAt, item.headOid, item.lastCommitAt, item.lastCommentAt]);
}

export function savedPreview(snapshot: Snapshot | null | undefined, item: InboxItem) {
  if (
    !snapshot ||
    item.environmentId !== snapshot.environmentId ||
    !sameAccount(snapshot.page, item)
  )
    return;
  return snapshot.previews.find((entry) => entry.key === keyOf(item));
}

export function savePreview(
  registry: AtomRegistry.AtomRegistry,
  item: InboxItem,
  preview: Preview,
) {
  const snapshot = registry.get(snapshots).get(item.environmentId);
  if (!snapshot || !sameAccount(snapshot.page, item)) return;
  const key = keyOf(item);
  const entry = { key, version: previewVersion(item), preview };
  replace(registry, item.environmentId, {
    ...snapshot,
    previews: [entry, ...snapshot.previews.filter((existing) => existing.key !== key)].slice(
      0,
      PREVIEW_LIMIT,
    ),
  });
}

interface CacheOptions {
  enabled: boolean;
  ownIssues: boolean;
  ownPullRequests: boolean;
  pending: boolean;
  failed: ReadonlySet<EnvironmentId>;
}

const accessLost = (reason: InboxListResult["stale"]) =>
  reason === "account-changed" || reason === "denied" || reason === "unavailable";

export function useSavedInboxPages(live: Pages, options: CacheOptions): Pages {
  const { enabled, ownIssues, ownPullRequests, pending, failed } = options;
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
      const result = await runAtomCommand(target, load, id, { signal, reportFailure: false });
      if (signal.aborted) return;
      const value = result._tag === "Success" ? Option.getOrNull(result.value) : null;
      const snapshot = value?.environmentId === id ? value : null;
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

  const first = new Map<EnvironmentId, InboxListResult>();
  const blocked = new Set<EnvironmentId>();
  for (const [id, page] of live) {
    if (!first.has(id)) first.set(id, page);
    if (accessLost(page.stale) || accessLost(page.partial?.notifications)) blocked.add(id);
  }
  for (const { environmentId: id, connection, entry, serverConfig } of environments) {
    if (
      !entry.enabled ||
      connection.phase === "error" ||
      connection.phase === "unsupported" ||
      connection.awaitingApproval ||
      (serverConfig && !serverConfig.environment.capabilities.githubInbox) ||
      (connection.phase === "connected" &&
        (failed.has(id) || readEnvironmentScopeDenied(id, AuthSourceControlWriteScope)))
    ) {
      blocked.add(id);
    }
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Persist successful complete first pages and purge after explicit loss of access.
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
      const page = first.get(id);
      if (!page) continue;
      const same =
        previous &&
        sameAccount(previous.page, page) &&
        ownIssues === previous.ownIssues &&
        ownPullRequests === previous.ownPullRequests;
      if (pending || page.partial || page.stale) {
        if (previous && !same) replace(registry, id, null);
        continue;
      }
      if (same && Equal.equals(previous.page, page)) continue;
      replace(registry, id, {
        environmentId: id,
        ownIssues,
        ownPullRequests,
        page,
        previews: same ? previous.previews : [],
      });
    }
  }, [enabled, blocked, ids, first, saved, registry, pending, isReady, ownIssues, ownPullRequests]);

  if (!enabled || !isReady) return [];
  const result: Array<readonly [EnvironmentId, InboxListResult]> = [];
  for (const id of ids) {
    const snapshot = saved.get(id);
    const current = first.get(id);
    if (!snapshot || blocked.has(id) || (current && !sameAccount(snapshot.page, current))) continue;
    if (snapshot.ownIssues !== ownIssues || snapshot.ownPullRequests !== ownPullRequests) continue;
    result.push([id, snapshot.page]);
  }
  return result;
}
