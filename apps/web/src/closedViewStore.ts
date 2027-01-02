import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { INCOGNITO_BROWSER_PROFILE_ID } from "@t3tools/contracts/browserProfile";
import { ChatFileAttachment } from "@t3tools/contracts/chatAttachment";
import { ScopedThreadRef } from "@t3tools/contracts/environment";
import { PreviewSessionSnapshot } from "@t3tools/contracts/preview";
import * as Schema from "effect/Schema";
import { create } from "zustand";
import { persist } from "zustand/middleware";

import { decodeLinkedThreadSurface } from "./linkedThreadSurface";
import { createTabMergedStorage } from "./lib/storage";
import { randomUUID } from "./lib/utils";
import { decodeThreadSurface, type RightPanelSurface } from "./rightPanelStore";

export type ClosedView =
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

const MAX_ENTRIES = 20;

/** Oldest first and keyed by id, so a browser tab's save keeps what other tabs closed. */
type SavedClosedViews = { entriesById: Record<string, ClosedViewEntry> };

const entriesById = (entries: ReadonlyArray<ClosedViewEntry>): SavedClosedViews => ({
  entriesById: Object.fromEntries(entries.map((entry) => [entry.id, entry])),
});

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
          ].slice(0, MAX_ENTRIES),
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
      storage: createTabMergedStorage(),
      version: 4,
      migrate: (persisted) => {
        // Version 3 and older saved a list, newest first.
        const saved = persisted as { entries?: unknown; entriesById?: unknown } | null;
        const entries: ReadonlyArray<unknown> = Array.isArray(saved?.entries)
          ? saved.entries.toReversed()
          : Object.values(saved?.entriesById ?? {});
        return entriesById(
          entries.map(renamedSideChatTab).filter(isClosedViewEntry).filter(isPersistentView),
        );
      },
      partialize: ({ entries }) => entriesById(entries.filter(isPersistentView).toReversed()),
      merge: (persisted, current) => ({
        ...current,
        entries: Object.values((persisted as SavedClosedViews | undefined)?.entriesById ?? {})
          .toReversed()
          .slice(0, MAX_ENTRIES),
      }),
    },
  ),
);
