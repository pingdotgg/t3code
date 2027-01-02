import { Toast } from "@base-ui/react/toast";
import type { ComponentPropsWithoutRef, ReactNode } from "react";
import type { ScopedThreadRef, ThreadId } from "@t3tools/contracts";

import { getActiveAppWindow } from "~/lib/ownerWindow";

export type ThreadToastData = {
  threadRef?: ScopedThreadRef | null;
  threadId?: ThreadId | null;
  targetDocument?: Document | null;
  leadingIcon?: ReactNode;
  tooltipStyle?: boolean;
  onClose?: (() => void) | undefined;
  dismissAfterVisibleMs?: number;
  fullDescription?: boolean;
  hideCopyButton?: boolean;
  additionalActions?: ReadonlyArray<{
    id: string;
    props: ComponentPropsWithoutRef<"button">;
  }>;
  secondaryActionProps?: ComponentPropsWithoutRef<"button">;
  secondaryActionVariant?:
    | "default"
    | "destructive"
    | "destructive-outline"
    | "ghost"
    | "link"
    | "outline"
    | "secondary";
  expandableContent?: ReactNode;
  expandableLabels?: { expand?: string; collapse?: string };
  expandableDescriptionTrigger?: boolean;
  actionLayout?: "inline" | "stacked-end";
  actionVariant?:
    | "default"
    | "destructive"
    | "destructive-outline"
    | "ghost"
    | "link"
    | "outline"
    | "secondary";
};

type BaseToastManager = ReturnType<typeof Toast.createToastManager<ThreadToastData>>;
type ToastManagerListener = Parameters<BaseToastManager[" subscribe"]>[0];
type ToastManagerEvent = Parameters<ToastManagerListener>[0];

export type RoutedToastManager = BaseToastManager & {
  forDocument(ownerDoc: Document): BaseToastManager;
  ownerDocumentOf(toastId: string): Document | undefined;
};

const fallbackDocument = {} as Document;
export const threadToastVisibleTimeoutRemainingMs = new Map<string, number>();

function defaultDocument(): Document {
  return typeof document !== "undefined" ? document : fallbackDocument;
}

function activeAppDocument(): Document {
  if (typeof window !== "undefined") {
    const activeDoc = getActiveAppWindow().document;
    if (activeDoc) return activeDoc;
  }
  return defaultDocument();
}

function createWindowRoutedToastManager(
  resolveTargetDocument: (event: ToastManagerEvent) => Document | null,
): RoutedToastManager {
  const manager = Toast.createToastManager<ThreadToastData>();
  const listenersByDoc = new Map<Document, Set<ToastManagerListener>>();
  const scopedManagers = new WeakMap<Document, BaseToastManager>();
  const toastDocById = new Map<string, Document>();
  const pending: ToastManagerEvent[] = [];

  const emitToDoc = (doc: Document, event: ToastManagerEvent): boolean => {
    const docListeners = listenersByDoc.get(doc);
    if (!docListeners || docListeners.size === 0) return false;
    for (const listener of docListeners) listener(event);
    return true;
  };

  const fallbackTargetDoc = (): Document | null => {
    const main = defaultDocument();
    if (listenersByDoc.has(main)) return main;
    return listenersByDoc.keys().next().value ?? null;
  };

  manager[" subscribe"]((event) => {
    if (listenersByDoc.size === 0) {
      pending.push(event);
      return;
    }
    if (event.action === "update" || event.action === "close") {
      const id = event.options.id;
      const ownerDoc = id !== undefined ? toastDocById.get(id) : undefined;
      if (event.action === "close" && id !== undefined) toastDocById.delete(id);
      if (ownerDoc && emitToDoc(ownerDoc, event)) return;
      for (const docListeners of listenersByDoc.values()) {
        for (const listener of docListeners) listener(event);
      }
      return;
    }
    const preferredDoc = resolveTargetDocument(event);
    const targetDoc =
      preferredDoc && listenersByDoc.has(preferredDoc) ? preferredDoc : fallbackTargetDoc();
    if (!targetDoc) {
      pending.push(event);
      return;
    }
    if (event.action === "add" && event.options.id !== undefined) {
      toastDocById.set(event.options.id, targetDoc);
    }
    emitToDoc(targetDoc, event);
  });

  const subscribeForDoc = (ownerDoc: Document, listener: ToastManagerListener) => {
    let set = listenersByDoc.get(ownerDoc);
    if (!set) {
      set = new Set();
      listenersByDoc.set(ownerDoc, set);
    }
    set.add(listener);
    if (pending.length > 0) {
      for (const event of pending.splice(0)) {
        if (event.action === "add" && event.options.id !== undefined) {
          toastDocById.set(event.options.id, ownerDoc);
        } else if (event.action === "close" && event.options.id !== undefined) {
          toastDocById.delete(event.options.id);
        }
        listener(event);
      }
    }
    return () => {
      const current = listenersByDoc.get(ownerDoc);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        listenersByDoc.delete(ownerDoc);
        for (const [id, doc] of toastDocById) {
          if (doc === ownerDoc) {
            toastDocById.delete(id);
            threadToastVisibleTimeoutRemainingMs.delete(id);
          }
        }
      }
    };
  };

  return {
    ...manager,
    " subscribe"(listener) {
      return subscribeForDoc(defaultDocument(), listener);
    },
    forDocument(ownerDoc) {
      const existing = scopedManagers.get(ownerDoc);
      if (existing) return existing;
      const scoped: BaseToastManager = {
        ...manager,
        " subscribe"(listener) {
          return subscribeForDoc(ownerDoc, listener);
        },
      };
      scopedManagers.set(ownerDoc, scoped);
      return scoped;
    },
    ownerDocumentOf(toastId) {
      return toastDocById.get(toastId);
    },
  };
}

export const toastManager = createWindowRoutedToastManager((event) => {
  if (event.action === "add" && event.options.data?.targetDocument) {
    return event.options.data.targetDocument;
  }
  return activeAppDocument();
});

export const anchoredToastManager = createWindowRoutedToastManager((event) => {
  if (event.action === "add") {
    const anchor = event.options.positionerProps?.anchor;
    if (anchor && typeof anchor === "object" && "ownerDocument" in anchor && anchor.ownerDocument) {
      return anchor.ownerDocument;
    }
    if (event.options.data?.targetDocument) return event.options.data.targetDocument;
  }
  return activeAppDocument();
});
