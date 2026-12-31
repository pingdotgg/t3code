import { useAtomValue } from "@effect/atom-react";
import {
  parseScopedThreadKey,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import { retryFailedQueriesOnMount } from "@t3tools/client-runtime/state/runtime";
import { type EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { PreviewEvent, PreviewListResult } from "@t3tools/contracts/preview";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import {
  applyPreviewServerEvent,
  previewStateAtom,
  readThreadPreviewState,
  reconcilePreviewServerSessions,
} from "~/previewStateStore";
import { isElectron } from "~/env";
import { previewEnvironment } from "~/state/preview";

class PreviewSessionThreadKeyParseError extends Schema.TaggedError<PreviewSessionThreadKeyParseError>()(
  "PreviewSessionThreadKeyParseError",
  { threadKey: Schema.String },
) {
  override get message(): string {
    return `Invalid scoped preview thread key: ${this.threadKey}`;
  }
}

export const PREVIEW_SESSION_SYNC_IDLE_TTL_MS = 5 * 60_000;

export function createPreviewSessionSyncAtom<EList = unknown, EEvents = unknown>(deps: {
  readonly list: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: { readonly threadId: ThreadId };
  }) => Atom.Atom<AsyncResult.AsyncResult<PreviewListResult, EList>>;
  readonly events: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: Record<string, never>;
  }) => Atom.Atom<AsyncResult.AsyncResult<PreviewEvent, EEvents>>;
  readonly idleTtlMs?: number;
}) {
  const idleTtlMs = deps.idleTtlMs ?? PREVIEW_SESSION_SYNC_IDLE_TTL_MS;
  const listOf = (threadKey: string) => {
    const threadRef = parseScopedThreadKey(threadKey);
    if (threadRef === null) {
      throw new PreviewSessionThreadKeyParseError({ threadKey });
    }
    return [
      threadRef,
      deps.list({
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId },
      }),
    ] as const;
  };
  const sync = Atom.family((threadKey: string) => {
    const [threadRef, sessionsAtom] = listOf(threadKey);
    const eventsAtom = deps.events({
      environmentId: threadRef.environmentId,
      input: {},
    });

    return Atom.make((get) => {
      let disposed = false;
      let reconciled = false;
      let eventsVersion = 0;

      const reconcileSessions = (result: Atom.Type<typeof sessionsAtom>) => {
        if (result.waiting || !AsyncResult.isSuccess(result)) return;
        reconcilePreviewServerSessions(threadRef, result.value);
        if (!readThreadPreviewState(threadRef).listLoaded) {
          // An event overtook the initial list; retry before using the partial index for surface cleanup.
          queueMicrotask(() => {
            if (!disposed) get.refresh(sessionsAtom);
          });
        }
      };

      const applyLatestEvent = (result: Atom.Type<typeof eventsAtom>) => {
        if (!AsyncResult.isSuccess(result) || result.value.threadId !== threadRef.threadId) return;
        const currentEpoch = readThreadPreviewState(threadRef).serverEpoch;
        if (currentEpoch !== null && currentEpoch !== result.value.serverEpoch) {
          get.refresh(sessionsAtom);
          return;
        }
        applyPreviewServerEvent(threadRef, result.value);
      };

      get.addFinalizer(() => {
        disposed = true;
      });
      const initialEvent = get.once(eventsAtom);
      get.subscribe(sessionsAtom, (result) => {
        reconciled = true;
        reconcileSessions(result);
      });
      get.subscribe(eventsAtom, (result) => {
        eventsVersion += 1;
        applyLatestEvent(result);
      });
      get.mount(sessionsAtom);
      get.mount(eventsAtom);
      queueMicrotask(() => {
        if (disposed) return;
        if (!reconciled) reconcileSessions(get.once(sessionsAtom));
        if (eventsVersion === 0) applyLatestEvent(initialEvent);
      });
    }).pipe(Atom.setIdleTTL(idleTtlMs), Atom.withLabel(`preview:session-sync:${threadKey}`));
  });
  // Keyed by view as well as thread: the sync stays built while anything holds it, which skips
  // the list's own check on mount, so each view that opens retries a failed list itself.
  const view = Atom.family((key: string) => {
    const threadKey = key.slice(key.indexOf(":") + 1);
    return sync(threadKey).pipe(retryFailedQueriesOnMount([listOf(threadKey)[1]]));
  });
  return {
    /** Held for its idle TTL, and by the desktop host while the thread has tabs. */
    sync,
    view: (threadKey: string, mountScope: PreviewSessionMountScope) =>
      view(`${mountScope}:${threadKey}`),
  };
}

type PreviewSessionMountScope = "chat" | "panel";

const previewSession = createPreviewSessionSyncAtom(previewEnvironment);

export function usePreviewSession(
  threadRef: ScopedThreadRef,
  mountScope: PreviewSessionMountScope,
): void {
  useAtomValue(previewSession.view(scopedThreadKey(threadRef), mountScope));
}

const inactiveAtom = Atom.make(() => undefined);

// Discover background tabs without listing every thread at startup. Keep each
// sync while the thread has tabs so later events still arrive while chat is
// absent, then release it so closed previews stop costing a list and a fan-out.
const desktopHostedPreviewSyncAtom = Atom.family((environmentId: EnvironmentId) => {
  const eventsAtom = previewEnvironment.events({ environmentId, input: {} });
  return Atom.make((get) => {
    const releaseByThreadId = new Map<string, () => void>();
    get.addFinalizer(() => {
      for (const release of releaseByThreadId.values()) release();
    });
    get.subscribe(
      eventsAtom,
      (result) => {
        if (!AsyncResult.isSuccess(result) || result.value.type === "closed") return;
        const threadId = result.value.threadId;
        if (releaseByThreadId.has(threadId)) return;
        const threadKey = scopedThreadKey(scopeThreadRef(environmentId, ThreadId.make(threadId)));
        const unmount = get.registry.mount(previewSession.sync(threadKey));
        // The opening event may not be applied yet, so wait until a tab has
        // been seen. A pending local close can still be cancelled and restored.
        let hadSessions = false;
        const unwatch = get.registry.subscribe(
          previewStateAtom(threadKey),
          (state) => {
            if (Object.keys(state.sessions).length > 0) hadSessions = true;
            else if (hadSessions && state.suppressedTabIds.size === 0) release();
          },
          { immediate: true },
        );
        function release() {
          unwatch();
          unmount();
          releaseByThreadId.delete(threadId);
        }
        releaseByThreadId.set(threadId, release);
      },
      { immediate: true },
    );
  }).pipe(Atom.withLabel(`preview:desktop-hosted-sync:${environmentId}`));
});

export function useDesktopHostedPreviewSessions(environmentId: EnvironmentId | null): void {
  useAtomValue(
    isElectron && environmentId !== null
      ? desktopHostedPreviewSyncAtom(environmentId)
      : inactiveAtom,
  );
}
