import * as Hex from "effect/encoding/Hex";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { INCOGNITO_BROWSER_PROFILE_ID } from "@t3tools/contracts/browserProfile";
import { ChatFileAttachment } from "@t3tools/contracts/chatAttachment";
import { ScopedThreadRef } from "@t3tools/contracts/environment";
import { PreviewSessionSnapshot } from "@t3tools/contracts/preview";
import * as Schema from "effect/Schema";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import {
  isPaneHistoryEntry,
  isPaneTarget,
  paneTargetKey,
  type PaneHistoryEntry,
  type PaneTarget,
} from "./components/split/paneTargets";
import { decodeLinkedThreadSurface } from "./linkedThreadSurface";
import { createMemoryStorage, resolveStorage } from "./lib/storage";
import { decodeThreadSurface, isStudioSurfaceId, type RightPanelSurface } from "./rightPanelStore";

let closedViewIdCounter = 0;
function nextClosedViewId(): string {
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6]! & 0x0f) | 0x40;
    bytes[8] = (bytes[8]! & 0x3f) | 0x80;
    const hex = Hex.encode(bytes);
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  closedViewIdCounter += 1;
  return `closed-${Date.now()}-${closedViewIdCounter}`;
}

export type ClosedView =
  | {
      kind: "panel-tab";
      threadRef: ScopedThreadRef;
      surface: Exclude<RightPanelSurface, { kind: "terminal" }>;
    }
  | { kind: "browser"; threadRef: ScopedThreadRef; snapshot: PreviewSessionSnapshot }
  | {
      kind: "split-pane";
      target: PaneTarget;
      history: ReadonlyArray<PaneHistoryEntry>;
      historyIndex: number;
      columnIndex: number;
      rowIndex: number;
    };

export type ClosedViewEntry = ClosedView & { id: string };

interface ClosedViewStoreState {
  entries: ClosedViewEntry[];
  remember: (view: ClosedView) => string;
  defer: (id: string) => void;
  remove: (id: string) => void;
  forget: (view: ClosedView) => void;
}

const sameTarget = (entry: ClosedViewEntry, view: ClosedView): boolean => {
  if (entry.kind !== view.kind) return false;
  if (entry.kind === "split-pane" && view.kind === "split-pane") {
    return paneTargetKey(entry.target) === paneTargetKey(view.target);
  }
  if (entry.kind === "split-pane" || view.kind === "split-pane") return false;
  if (scopedThreadKey(entry.threadRef) !== scopedThreadKey(view.threadRef)) {
    return false;
  }
  switch (entry.kind) {
    case "panel-tab":
      return view.kind === "panel-tab" && entry.surface.id === view.surface.id;
    case "browser":
      return view.kind === "browser" && entry.snapshot.tabId === view.snapshot.tabId;
  }
};

const isPersistentView = (entry: ClosedViewEntry) =>
  entry.kind !== "browser" || entry.snapshot.profileId !== INCOGNITO_BROWSER_PROFILE_ID;

const isThreadRef = Schema.is(ScopedThreadRef);
const isSnapshot = Schema.is(PreviewSessionSnapshot);
const isAttachment = Schema.is(ChatFileAttachment);

const isClosedViewEntry = (entry: unknown): entry is ClosedViewEntry => {
  const view = entry as ClosedViewEntry | null;
  if (!view || typeof view.id !== "string") return false;
  if (view.kind === "split-pane") {
    return (
      isPaneTarget(view.target) &&
      Array.isArray(view.history) &&
      view.history.length > 0 &&
      view.history.every(isPaneHistoryEntry) &&
      Number.isSafeInteger(view.historyIndex) &&
      view.historyIndex >= 0 &&
      view.historyIndex < view.history.length &&
      Number.isSafeInteger(view.columnIndex) &&
      view.columnIndex >= 0 &&
      Number.isSafeInteger(view.rowIndex) &&
      view.rowIndex >= 0
    );
  }
  if (!isThreadRef(view.threadRef)) return false;
  if (view.kind === "browser") return isSnapshot(view.snapshot);
  if (view.kind !== "panel-tab") return false;
  const surface = view.surface;
  if (!surface || typeof surface.id !== "string") return false;
  switch (surface.kind) {
    case "diff":
    case "files":
    case "pull-requests":
    case "subagents":
      return surface.id === surface.kind;
    case "studio":
      return isStudioSurfaceId(surface.id);
    case "preview":
      return surface.resourceId === null || typeof surface.resourceId === "string";
    case "file":
      return (
        typeof surface.relativePath === "string" &&
        (surface.revealLine === null || Number.isSafeInteger(surface.revealLine)) &&
        Number.isSafeInteger(surface.revealRequestId) &&
        (surface.attachment === undefined || isAttachment(surface.attachment))
      );
    case "device":
      return (
        (surface.title === undefined || typeof surface.title === "string") &&
        (surface.target === undefined ||
          (surface.target !== null &&
            typeof surface.target.hostId === "string" &&
            typeof surface.target.deviceId === "string" &&
            typeof surface.target.name === "string" &&
            (surface.target.platform === "ios" || surface.target.platform === "android")))
      );
    case "thread":
      return typeof surface.threadId === "string" && surface.id === `thread:${surface.threadId}`;
    case "linked-thread":
      return (
        (surface.title === null || typeof surface.title === "string") &&
        decodeLinkedThreadSurface(surface)?.id === surface.id
      );
    case "pull-request":
      return (
        typeof surface.projectId === "string" &&
        typeof surface.repository === "string" &&
        Number.isSafeInteger(surface.number) &&
        surface.number > 0 &&
        (surface.environmentId === undefined || typeof surface.environmentId === "string") &&
        (surface.host === undefined || typeof surface.host === "string") &&
        (surface.url === undefined || typeof surface.url === "string")
      );
    case "issue":
      return (
        typeof surface.projectId === "string" &&
        typeof surface.tracker === "string" &&
        typeof surface.scope === "string" &&
        typeof surface.key === "string" &&
        (surface.environmentId === undefined || typeof surface.environmentId === "string") &&
        (surface.host === undefined || typeof surface.host === "string") &&
        (surface.url === undefined || typeof surface.url === "string")
      );
    case "workflow-run":
      return (
        typeof surface.environmentId === "string" &&
        typeof surface.runId === "string" &&
        typeof surface.title === "string"
      );
    default:
      return false;
  }
};

/** A closed side chat tab saved before its surface became `thread`. */
const renamedSideChatTab = (entry: unknown): unknown => {
  const view = entry as { kind?: unknown; surface?: { kind?: unknown } | null } | null;
  if (view?.kind !== "panel-tab" || view.surface?.kind !== "side-chat") return entry;
  return { ...view, surface: decodeThreadSurface(view.surface) };
};

export const useClosedViewStore = create<ClosedViewStoreState>()(
  persist(
    (set) => ({
      entries: [],
      remember: (view) => {
        const id = nextClosedViewId();
        set((state) => ({
          entries: [
            { ...view, id },
            ...state.entries.filter((entry) => !sameTarget(entry, view)),
          ].slice(0, 20),
        }));
        return id;
      },
      defer: (id) =>
        set((state) => {
          const entry = state.entries.find((entry) => entry.id === id);
          return entry
            ? { entries: [...state.entries.filter((entry) => entry.id !== id), entry] }
            : state;
        }),
      remove: (id) =>
        set((state) => ({ entries: state.entries.filter((entry) => entry.id !== id) })),
      forget: (view) =>
        set((state) => {
          const entries = state.entries.filter((entry) => !sameTarget(entry, view));
          return entries.length === state.entries.length ? state : { entries };
        }),
    }),
    {
      name: "t3code:closed-views:v2",
      storage: createJSONStorage(() => {
        try {
          return resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined);
        } catch {
          return createMemoryStorage();
        }
      }),
      version: 5,
      migrate: (persisted) => {
        const entries = (persisted as Partial<Pick<ClosedViewStoreState, "entries">> | null)
          ?.entries;
        return {
          entries: Array.isArray(entries)
            ? entries.map(renamedSideChatTab).filter(isClosedViewEntry).filter(isPersistentView)
            : [],
        };
      },
      partialize: ({ entries }) => ({ entries: entries.filter(isPersistentView) }),
    },
  ),
);
