import { useAtomValue } from "@effect/atom-react";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  type ArchivedSnapshotEntry,
  createArchivedThreadSnapshotsAtomFamily,
  type EnvironmentThreadState,
  type EnvironmentThreadStatus,
  makeArchivedThreadsEnvironmentKey,
  visibilityParentKey,
} from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId, OrchestrationV2AppThread, ScopedThreadRef } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { orchestrationEnvironment } from "../state/orchestration";
import { serverEnvironment } from "../state/server";
import { environmentThreadShells } from "../state/threads";
import { appAtomRegistry } from "../rpc/atomRegistry";

const EMPTY_HIDDEN_KEYS: ReadonlySet<string> = new Set();
const EMPTY_HIDING_ATOM = Atom.make(false).pipe(
  Atom.withLabel("web-archived-visibility:empty-hiding"),
);
const EMPTY_HIDDEN_KEYS_ATOM = Atom.make(EMPTY_HIDDEN_KEYS).pipe(
  Atom.withLabel("web-archived-visibility:empty-hidden-keys"),
);
const EMPTY_THREAD_SHELL_ATOM = Atom.make<EnvironmentThreadShell | null>(null).pipe(
  Atom.withLabel("web-archived-visibility:empty-shell"),
);
const EMPTY_HIDDEN_TAGS_ATOM = Atom.make<ReadonlyArray<string> | null>(null).pipe(
  Atom.withLabel("web-archived-visibility:empty-hidden-tags"),
);
const EMPTY_CONFIG_LOADED_ATOM = Atom.make(true).pipe(
  Atom.withLabel("web-archived-visibility:empty-config-loaded"),
);

// Checks config readiness across the full visibility ancestry (e.g. archived subagent -> parent in A -> root in B)
// so a child never flashes before an ancestor environment's recording-mode tags have loaded.
const ancestryConfigLoadedAtom = Atom.family((key: string) => {
  const [envId, initialParentKey] = JSON.parse(key) as [EnvironmentId, string | null];
  return Atom.make((get) => {
    if (get(serverEnvironment.configValueAtom(envId)) === null) return false;
    if (initialParentKey === null) return true;
    const enabled = new Set(enabledEnvironmentIds(get(environmentCatalog.catalogValueAtom)));
    const seen = new Set<string>();
    let cursorKey: string | null = initialParentKey;
    while (cursorKey !== null && !seen.has(cursorKey)) {
      seen.add(cursorKey);
      const cursorRef = parseThreadKey(cursorKey);
      if (cursorRef === null) break;
      if (
        cursorRef.environmentId !== envId &&
        enabled.has(cursorRef.environmentId) &&
        get(serverEnvironment.configValueAtom(cursorRef.environmentId)) === null
      ) {
        return false;
      }
      const shell = get(environmentThreadShells.quietThreadShellAtom(cursorRef));
      if (shell === null) break;
      cursorKey = visibilityParentKey(cursorRef.environmentId, {
        delegatedFrom: shell.delegatedFrom ?? undefined,
        lineage: shell.lineage,
      });
    }
    return true;
  }).pipe(
    Atom.setIdleTTL(0),
    Atom.withLabel(`web-archived-visibility:ancestry-config-loaded:${key}`),
  );
});

const ancestryConfigLoadedKey = (environmentId: EnvironmentId, parentKey: string | null) =>
  JSON.stringify([environmentId, parentKey]);

function archivedSnapshotAtom(environmentId: EnvironmentId) {
  return orchestrationEnvironment.archivedShellSnapshot({
    environmentId,
    input: {},
  });
}

const archivedSnapshotsAtom = createArchivedThreadSnapshotsAtomFamily({
  getSnapshotAtom: archivedSnapshotAtom,
  hiddenThreadTagsAtom: serverEnvironment.hiddenThreadTagsAtom,
  hiddenThreadKeysAtom: environmentThreadShells.hiddenThreadKeysAtom,
  liveThreadRefsAtom: environmentThreadShells.threadRefsAtom,
  anyEnvironmentHidingAtom: environmentThreadShells.anyEnvironmentHidingAtom,
  labelPrefix: "web:archived-thread-snapshots",
});

export function refreshArchivedThreadsForEnvironment(environmentId: EnvironmentId): void {
  appAtomRegistry.refresh(archivedSnapshotAtom(environmentId));
}

export function useArchivedThreadSnapshots(environmentIds: ReadonlyArray<EnvironmentId>): {
  readonly snapshots: ReadonlyArray<ArchivedSnapshotEntry>;
  readonly error: string | null;
  readonly isLoading: boolean;
  readonly refresh: () => void;
} {
  const environmentKey = makeArchivedThreadsEnvironmentKey(environmentIds);
  const result = useAtomValue(archivedSnapshotsAtom(environmentKey));
  const refresh = () => {
    for (const environmentId of environmentIds) {
      appAtomRegistry.refresh(archivedSnapshotAtom(environmentId));
    }
  };

  return {
    ...result,
    refresh,
  };
}

function hasHiddenThreadTag(
  tags: ReadonlyArray<string> | undefined,
  hiddenTags: ReadonlyArray<string> | null,
): boolean {
  return hiddenTags?.some((tag) => tags?.includes(tag) === true) === true;
}

type OffShellVisibilityThread = Pick<
  OrchestrationV2AppThread,
  "archivedAt" | "delegatedFrom" | "forkedFrom" | "lineage" | "tags"
>;

export interface OffShellVisibilityResult {
  readonly blocked: boolean;
  readonly pending: boolean;
  readonly error: string | null;
}

/**
 * Pure visibility decision for off-shell threads (archived threads, unlisted subagents).
 * - Before relevant server configs load on cold start, waits so cached hidden transcripts never flash.
 * - While recording mode hides tags, requires live detail: root threads check `thread.tags` directly;
 *   children stay fail-closed unless their active parent is loaded and visible (matching active shells).
 */
export function resolveOffShellVisibility(input: {
  readonly ref: ScopedThreadRef | null;
  readonly configLoaded: boolean;
  readonly hidingAnywhere: boolean;
  readonly hiddenKeys: ReadonlySet<string>;
  readonly hiddenTags: ReadonlyArray<string> | null;
  readonly detailStatus: EnvironmentThreadStatus;
  readonly detailError: string | null;
  readonly thread: OffShellVisibilityThread | null;
  readonly parentKey: string | null;
  readonly parentShellPresent: boolean;
}): OffShellVisibilityResult {
  if (input.ref === null) return { blocked: false, pending: false, error: null };
  if (!input.configLoaded) return { blocked: true, pending: true, error: null };
  if (!input.hidingAnywhere) return { blocked: false, pending: false, error: null };
  if (input.hiddenKeys.has(threadKey(input.ref))) {
    return { blocked: true, pending: false, error: null };
  }
  if (input.detailStatus !== "live" || input.thread === null) {
    return input.detailError !== null
      ? { blocked: true, pending: false, error: input.detailError }
      : { blocked: true, pending: true, error: null };
  }
  if (input.parentKey === null) {
    const visible = !hasHiddenThreadTag(input.thread.tags, input.hiddenTags);
    return { blocked: !visible, pending: false, error: null };
  }
  const visibleViaParent = input.parentShellPresent && !input.hiddenKeys.has(input.parentKey);
  return { blocked: !visibleViaParent, pending: false, error: null };
}

function useOffShellVisibilityState(
  ref: ScopedThreadRef | null,
  detailStatus: EnvironmentThreadStatus,
  thread: OffShellVisibilityThread | null,
  detailError: string | null,
): OffShellVisibilityResult {
  const parentKey =
    ref !== null && thread !== null ? visibilityParentKey(ref.environmentId, thread) : null;
  const parentRef = parentKey === null ? null : parseThreadKey(parentKey);
  const configLoaded = useAtomValue(
    ref === null
      ? EMPTY_CONFIG_LOADED_ATOM
      : ancestryConfigLoadedAtom(ancestryConfigLoadedKey(ref.environmentId, parentKey)),
  );
  const hidingAnywhere = useAtomValue(
    ref === null ? EMPTY_HIDING_ATOM : environmentThreadShells.anyEnvironmentHidingAtom,
  );
  const hiddenKeys = useAtomValue(
    ref === null ? EMPTY_HIDDEN_KEYS_ATOM : environmentThreadShells.hiddenThreadKeysAtom,
  );
  const hiddenTags = useAtomValue(
    hidingAnywhere && ref !== null
      ? serverEnvironment.hiddenThreadTagsAtom(ref.environmentId)
      : EMPTY_HIDDEN_TAGS_ATOM,
  );
  const parentShell = useAtomValue(
    hidingAnywhere && parentRef !== null
      ? environmentThreadShells.quietThreadShellAtom(parentRef)
      : EMPTY_THREAD_SHELL_ATOM,
  );

  return resolveOffShellVisibility({
    ref,
    configLoaded,
    hidingAnywhere,
    hiddenKeys,
    hiddenTags,
    detailStatus,
    detailError,
    thread,
    parentKey,
    parentShellPresent: parentShell !== null,
  });
}

/**
 * Resolves whether an off-shell thread (such as an archived thread or unlisted subagent) may be
 * displayed while tag hiding is active. Shared by full routes and embedded side-thread panes.
 */
export function useOffShellThreadVisibility(
  ref: ScopedThreadRef | null,
  detail: EnvironmentThreadState,
): OffShellVisibilityResult {
  const thread = Option.getOrNull(Option.map(detail.data, (projection) => projection.thread));
  return useOffShellVisibilityState(ref, detail.status, thread, Option.getOrNull(detail.error));
}

/** Reactive visibility check for global off-shell shell readers so hidden threads never leak metadata. */
export function useOffShellThreadAllowed(
  ref: ScopedThreadRef | null,
  detailStatus: EnvironmentThreadStatus,
  thread: OffShellVisibilityThread | null,
): boolean {
  return !useOffShellVisibilityState(ref, detailStatus, thread, null).blocked;
}

/** Imperative visibility check matching `useOffShellThreadAllowed`. */
export function readOffShellThreadAllowed(
  ref: ScopedThreadRef,
  detailStatus: EnvironmentThreadStatus,
  thread: OffShellVisibilityThread,
): boolean {
  const parentKey = visibilityParentKey(ref.environmentId, thread);
  const parentRef = parentKey === null ? null : parseThreadKey(parentKey);
  const configLoaded = appAtomRegistry.get(
    ancestryConfigLoadedAtom(ancestryConfigLoadedKey(ref.environmentId, parentKey)),
  );
  if (!configLoaded) return false;
  const hidingAnywhere = appAtomRegistry.get(environmentThreadShells.anyEnvironmentHidingAtom);
  if (!hidingAnywhere) return true;
  const hiddenKeys = appAtomRegistry.get(environmentThreadShells.hiddenThreadKeysAtom);
  const hiddenTags = appAtomRegistry.get(serverEnvironment.hiddenThreadTagsAtom(ref.environmentId));
  const parentShellPresent =
    parentRef !== null &&
    appAtomRegistry.get(environmentThreadShells.quietThreadShellAtom(parentRef)) !== null;

  return !resolveOffShellVisibility({
    ref,
    configLoaded,
    hidingAnywhere,
    hiddenKeys,
    hiddenTags,
    detailStatus,
    detailError: null,
    thread,
    parentKey,
    parentShellPresent,
  }).blocked;
}
