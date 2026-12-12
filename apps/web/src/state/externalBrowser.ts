import { useAtomValue } from "@effect/atom-react";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ExternalBrowserAnnotationEvent,
  type ExternalBrowserHandoverEvent,
  type ExternalBrowserPointerEvent,
  type ExternalBrowserStateSnapshot,
  type PreviewAnnotationPayload,
  type ThreadId,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useGT } from "gt-react";
import { useEffect, useSyncExternalStore } from "react";

import { readComposerImageBytes } from "~/components/chat/composerAttachmentFiles";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import {
  type ComposerImageAttachment,
  type ComposerThreadTarget,
  useComposerDraftStore,
} from "~/composerDraftStore";
import { capturePreviewAnnotationScreenshot } from "~/lib/previewAnnotation";
import { readEnvironmentScope } from "~/state/session";

import { previewEnvironment } from "./preview";

const EMPTY_SNAPSHOT: ExternalBrowserStateSnapshot = {
  hosts: [],
  threadBindings: [],
};

interface ExternalBrowserMediaState {
  readonly pointersByTabId: Readonly<Record<string, ExternalBrowserPointerEvent>>;
}

const EMPTY_MEDIA: ExternalBrowserMediaState = {
  pointersByTabId: {},
};

const idleSnapshotAtom = Atom.make<ExternalBrowserStateSnapshot>(EMPTY_SNAPSHOT);
const idleMediaAtom = Atom.make<ExternalBrowserMediaState>(EMPTY_MEDIA);
const idlePumpAtom = Atom.make<null>(null);

export interface QueuedExternalAnnotation {
  readonly environmentId: EnvironmentId;
  readonly event: ExternalBrowserAnnotationEvent;
}

export interface QueuedExternalHandover {
  readonly environmentId: EnvironmentId;
  readonly event: ExternalBrowserHandoverEvent;
}

function createDeduplicatedQueue<T>(maxSeen: number) {
  const seenIds = new Set<string>();
  let items: ReadonlyArray<T> = [];
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => items,
    enqueue(id: string, item: T) {
      if (seenIds.has(id)) return;
      seenIds.add(id);
      if (seenIds.size > maxSeen) {
        const oldest = seenIds.values().next().value;
        if (oldest) seenIds.delete(oldest);
      }
      items = [...items, item];
      notify();
    },
    takeFirstMatching(predicate: (item: T) => boolean): T | null {
      const idx = items.findIndex(predicate);
      if (idx < 0) return null;
      const matched = items[idx]!;
      items = [...items.slice(0, idx), ...items.slice(idx + 1)];
      notify();
      return matched;
    },
  };
}

const annotationQueue = createDeduplicatedQueue<QueuedExternalAnnotation>(200);
const handoverQueue = createDeduplicatedQueue<QueuedExternalHandover>(100);

const enqueueExternalBrowserAnnotation = (
  environmentId: EnvironmentId,
  event: ExternalBrowserAnnotationEvent,
): void => {
  annotationQueue.enqueue(event.annotation.id, { environmentId, event });
};

const takeMatchingExternalAnnotation = (
  environmentId: EnvironmentId,
  threadId: ThreadId | null,
): QueuedExternalAnnotation | null =>
  annotationQueue.takeFirstMatching(
    (item) =>
      item.environmentId === environmentId &&
      (item.event.threadId === null || (threadId !== null && item.event.threadId === threadId)),
  );

const enqueueExternalBrowserHandover = (
  environmentId: EnvironmentId,
  event: ExternalBrowserHandoverEvent,
): void => {
  handoverQueue.enqueue(event.handoverId, { environmentId, event });
};

export function takeNextExternalBrowserHandover(): QueuedExternalHandover | null {
  return handoverQueue.takeFirstMatching(() => true);
}

export function useQueuedExternalBrowserAnnotations(): ReadonlyArray<QueuedExternalAnnotation> {
  return useSyncExternalStore(annotationQueue.subscribe, annotationQueue.getSnapshot);
}

export function useQueuedExternalBrowserHandovers(): ReadonlyArray<QueuedExternalHandover> {
  return useSyncExternalStore(handoverQueue.subscribe, handoverQueue.getSnapshot);
}

const externalBrowserMediaAtom = Atom.family((environmentId: EnvironmentId) => {
  let state: ExternalBrowserMediaState = EMPTY_MEDIA;
  return Atom.make((get) => {
    const result = get(previewEnvironment.externalBrowserEvents({ environmentId, input: {} }));
    if (AsyncResult.isInitial(result)) {
      state = EMPTY_MEDIA;
      return state;
    }
    const event = AsyncResult.getOrElse(result, () => null);
    if (!event) return state;
    switch (event.type) {
      case "snapshot": {
        const liveTabIds = new Set(
          event.snapshot.hosts.flatMap((host) => host.tabs.map((tab) => tab.tabId)),
        );
        const nextPointers = Object.fromEntries(
          Object.entries(state.pointersByTabId).filter(([tabId]) => liveTabIds.has(tabId)),
        );
        if (Object.keys(nextPointers).length === Object.keys(state.pointersByTabId).length) {
          return state;
        }
        state = {
          pointersByTabId: nextPointers,
        };
        break;
      }
      case "pointer":
        state = {
          ...state,
          pointersByTabId: { ...state.pointersByTabId, [event.event.tabId]: event.event },
        };
        break;
      default:
        return state;
    }
    return state;
  });
});

// Enqueues annotation & handover events directly on stream arrival without causing consumer re-renders.
const externalBrowserEventPumpAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const result = get(previewEnvironment.externalBrowserEvents({ environmentId, input: {} }));
    const event = AsyncResult.getOrElse(result, () => null);
    if (event?.type === "annotation") {
      enqueueExternalBrowserAnnotation(environmentId, event.event);
    } else if (event?.type === "handover") {
      enqueueExternalBrowserHandover(environmentId, event.event);
    }
    return null;
  }),
);

export function useExternalBrowserSnapshot(
  environmentId: EnvironmentId | null,
): ExternalBrowserStateSnapshot {
  return (
    useAtomValue(
      environmentId === null
        ? idleSnapshotAtom
        : previewEnvironment.externalBrowserSnapshot(environmentId),
    ) ?? EMPTY_SNAPSHOT
  );
}

export function useExternalBrowserMedia(
  environmentId: EnvironmentId | null,
): ExternalBrowserMediaState {
  return useAtomValue(
    environmentId === null ? idleMediaAtom : externalBrowserMediaAtom(environmentId),
  );
}

export function useExternalBrowserEventPump(environmentId: EnvironmentId | null): void {
  useAtomValue(environmentId === null ? idlePumpAtom : externalBrowserEventPumpAtom(environmentId));
}

const ANNOTATION_CLAIM_PREFIX = "t3:ext-ann-sent:";
const ANNOTATION_CLAIM_TTL_MS = 10 * 60 * 1000;

const claimAnnotationSendOnce = (annotationId: string): boolean => {
  const claimKey = `${ANNOTATION_CLAIM_PREFIX}${annotationId}`;
  const now = Date.now();
  try {
    for (let i = window.localStorage.length - 1; i >= 0; i--) {
      const key = window.localStorage.key(i);
      if (!key?.startsWith(ANNOTATION_CLAIM_PREFIX)) continue;
      const ts = Number(window.localStorage.getItem(key));
      if (!Number.isFinite(ts) || now - ts > ANNOTATION_CLAIM_TTL_MS) {
        window.localStorage.removeItem(key);
      }
    }
    if (window.localStorage.getItem(claimKey)) return false;
    window.localStorage.setItem(claimKey, String(now));
    return true;
  } catch {
    return true;
  }
};

export function useExternalBrowserAnnotations({
  environmentId,
  threadId,
  draftTarget,
  onSendAnnotation,
}: {
  readonly environmentId: EnvironmentId | null;
  readonly threadId: ThreadId | null;
  readonly draftTarget: ComposerThreadTarget | null;
  readonly onSendAnnotation?: (
    annotation: PreviewAnnotationPayload,
    image: ComposerImageAttachment | null,
  ) => void;
}): void {
  const gt = useGT();
  const addPreviewAnnotation = useComposerDraftStore((store) => store.addPreviewAnnotation);
  const addImage = useComposerDraftStore((store) => store.addImage);
  useExternalBrowserEventPump(environmentId);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to external browser annotation arrivals and drains them sequentially into the active draft
  useEffect(() => {
    if (!environmentId || !draftTarget) return;
    let cancelled = false;
    let draining = false;

    const drain = () => {
      if (cancelled || draining) return;
      draining = true;
      void (async () => {
        try {
          for (;;) {
            if (cancelled) break;
            let attachedCount = 0;
            let lastHostLabel = "";
            let pendingSend: {
              readonly annotation: PreviewAnnotationPayload;
              readonly image: ComposerImageAttachment | null;
            } | null = null;

            for (;;) {
              if (cancelled) break;
              const match = takeMatchingExternalAnnotation(environmentId, threadId);
              if (!match) break;
              const { event: incoming } = match;
              lastHostLabel = incoming.hostLabel;
              const capture = capturePreviewAnnotationScreenshot(incoming.annotation);
              const annotation =
                capture.status === "failed"
                  ? { ...incoming.annotation, screenshot: null }
                  : incoming.annotation;
              if (capture.status === "captured") {
                await readComposerImageBytes(capture.file);
              }
              if (cancelled) break;
              addPreviewAnnotation(draftTarget, annotation);
              const screenshotFile = capture.status === "captured" ? capture.file : null;
              const image =
                screenshotFile && annotation.screenshot
                  ? ({
                      type: "image",
                      id: annotation.id,
                      name: screenshotFile.name,
                      mimeType: screenshotFile.type,
                      sizeBytes: screenshotFile.size,
                      previewUrl: annotation.screenshot.dataUrl,
                      file: screenshotFile,
                    } satisfies ComposerImageAttachment)
                  : null;
              if (image) {
                addImage(draftTarget, image);
              }
              attachedCount++;
              if (incoming.submission === "send") {
                pendingSend = { annotation, image };
              }
            }

            if (attachedCount === 0 || cancelled) break;

            let sent = false;
            if (
              pendingSend &&
              readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) &&
              onSendAnnotation
            ) {
              const isVisible =
                typeof document === "undefined" || document.visibilityState === "visible";
              if (!isVisible) {
                // Let any visible tab claim first; if T3 is behind the browser, send after 200ms if unclaimed.
                await new Promise((resolve) => setTimeout(resolve, 200));
              } else if (attachedCount > 1) {
                // Yield past React's commit so ChatComposer syncs boxes 0..n-2 into its send refs before onSend runs.
                await new Promise((resolve) => setTimeout(resolve, 0));
              }
              if (!cancelled && claimAnnotationSendOnce(pendingSend.annotation.id)) {
                onSendAnnotation(pendingSend.annotation, pendingSend.image);
                sent = true;
              }
            }

            if (!cancelled && !sent) {
              toastManager.add(
                stackedThreadToast({
                  type: "success",
                  title:
                    attachedCount === 1
                      ? gt`Annotation attached from ${{ host: lastHostLabel }}`
                      : gt`${{ count: attachedCount }} annotations attached from ${{ host: lastHostLabel }}`,
                  description: gt`Add instructions in the composer and send.`,
                }),
              );
            }
          }
        } catch {
          // Keep draining flag consistent even if image reading fails.
        }
        draining = false;
      })();
    };

    drain();
    const unsubscribe = annotationQueue.subscribe(drain);
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [addImage, addPreviewAnnotation, draftTarget, environmentId, gt, onSendAnnotation, threadId]);
}
