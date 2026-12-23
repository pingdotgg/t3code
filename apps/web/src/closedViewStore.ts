import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  ChatFileAttachment,
  EnvironmentId,
  INCOGNITO_BROWSER_PROFILE_ID,
  PreviewSessionSnapshot,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { decodeLinkedThreadSurface } from "./linkedThreadSurface";
import { createMemoryStorage, resolveStorage } from "./lib/storage";
import { randomUUID } from "./lib/utils";
import { decodeThreadSurface, type RightPanelSurface } from "./rightPanelStore";
import type { DraftId } from "./composerDraftStore";

export const WORKFLOWS_PAGE_REF = scopeThreadRef(
  EnvironmentId.make("workflows-page"),
  ThreadId.make("workflows-page"),
);

const isTabAnchors = Schema.is(
  Schema.Struct({ before: Schema.Array(Schema.String), after: Schema.Array(Schema.String) }),
);

export function readClosedTabAnchors(anchors: unknown) {
  return isTabAnchors(anchors) ? anchors : undefined;
}

type ClosedTabPosition = {
  paneId: string;
  index: number;
  anchors?: { before: string[]; after: string[] };
};

export type ClosedView =
  | ({ kind: "chat"; threadRef: ScopedThreadRef; draftId?: DraftId } & ClosedTabPosition)
  /** A list page tab; `threadRef` is its list panel's sentinel ref. */
  | ({
      kind: "page";
      threadRef: ScopedThreadRef;
      page: "issues" | "pull-requests" | "workflows";
      href?: string;
    } & ClosedTabPosition)
  | {
      kind: "panel-tab";
      threadRef: ScopedThreadRef;
      surface: Exclude<RightPanelSurface, { kind: "terminal" }>;
    }
  | { kind: "browser"; threadRef: ScopedThreadRef; snapshot: PreviewSessionSnapshot };

export type ClosedViewEntry = ClosedView & { id: string };

interface ClosedViewStoreState {
  entries: ClosedViewEntry[];
  remember: (view: ClosedView) => string;
  replaceTabAnchor: (from: string, to: string) => void;
  defer: (id: string) => void;
  remove: (id: string) => void;
  forget: (view: ClosedView) => void;
}

const sameTarget = (entry: ClosedViewEntry, view: ClosedView): boolean => {
  if (
    entry.kind !== view.kind ||
    scopedThreadKey(entry.threadRef) !== scopedThreadKey(view.threadRef)
  ) {
    return false;
  }
  switch (entry.kind) {
    case "chat":
      return view.kind === "chat" && entry.draftId === view.draftId;
    case "page":
      return view.kind === "page" && entry.page === view.page;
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
  if (!view || typeof view.id !== "string" || !isThreadRef(view.threadRef)) return false;
  if (view.kind === "chat") {
    return (
      typeof view.paneId === "string" &&
      Number.isSafeInteger(view.index) &&
      view.index >= 0 &&
      (view.draftId === undefined || typeof view.draftId === "string")
    );
  }
  if (view.kind === "page") {
    return (
      (view.page === "issues" || view.page === "pull-requests" || view.page === "workflows") &&
      (view.href === undefined || typeof view.href === "string") &&
      typeof view.paneId === "string" &&
      Number.isSafeInteger(view.index) &&
      view.index >= 0
    );
  }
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
        const id = randomUUID();
        set((state) => ({
          entries: [
            { ...view, id },
            ...state.entries.filter((entry) => !sameTarget(entry, view)),
          ].slice(0, 20),
        }));
        return id;
      },
      replaceTabAnchor: (from, to) =>
        set((state) => {
          let changed = false;
          const entries = state.entries.map((entry) => {
            if (entry.kind !== "chat" && entry.kind !== "page") return entry;
            const anchors = readClosedTabAnchors(entry.anchors);
            if (!anchors || ![...anchors.before, ...anchors.after].includes(from)) return entry;
            changed = true;
            return {
              ...entry,
              anchors: {
                before: anchors.before.map((key) => (key === from ? to : key)),
                after: anchors.after.map((key) => (key === from ? to : key)),
              },
            };
          });
          return changed ? { entries } : state;
        }),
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
      version: 3,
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
