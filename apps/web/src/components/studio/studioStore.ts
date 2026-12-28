import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { isStudioAppId, STUDIO_APPS, type StudioAppId } from "@t3tools/contracts/studio";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { resolveStorage } from "../../lib/storage";

/** A workspace file the open app edits; its Save writes back to it. */
export interface StudioDocument {
  readonly environmentId: string;
  readonly cwd: string;
  readonly relativePath: string;
}

export interface StudioSession {
  readonly appId: StudioAppId;
  readonly document: StudioDocument | null;
  /** Bumped by `openDocument`, so the panel loads the same file again when asked twice. */
  readonly openRequestId: number;
}

/** Each Studio tab of a thread's panel has its own scope (`studioTabScope`); the dedicated Studio window uses this one. */
const STUDIO_WINDOW_SCOPE = "studio-window";

const TAB_SCOPE_SEPARATOR = "::";

/** A Studio tab's scope: its owner's thread key and its surface id. */
export const studioTabScopeForKey = (ownerKey: string, surfaceId: string): string =>
  `${ownerKey}${TAB_SCOPE_SEPARATOR}${surfaceId}`;

/** A Studio tab's scope: its owner thread and its surface id. */
export const studioTabScope = (threadRef: ScopedThreadRef, surfaceId: string): string =>
  studioTabScopeForKey(scopedThreadKey(threadRef), surfaceId);

/** The thread key of the panel that owns a Studio tab's scope; null for a Studio window's. */
export function studioTabOwnerKey(scope: string): string | null {
  const index = scope.lastIndexOf(TAB_SCOPE_SEPARATOR);
  return index <= 0 ? null : scope.slice(0, index);
}

/** The scope of one dedicated Studio window, by the window id in its URL. */
export const studioWindowScope = (windowId: string) => `${STUDIO_WINDOW_SCOPE}:${windowId}`;

export const isStudioWindowScope = (scope: string) =>
  scope === STUDIO_WINDOW_SCOPE || scope.startsWith(`${STUDIO_WINDOW_SCOPE}:`);

const DEFAULT_SESSION: StudioSession = {
  appId: STUDIO_APPS[0]!.id,
  document: null,
  openRequestId: 0,
};

interface StudioStore {
  readonly sessions: Readonly<Record<string, StudioSession>>;
  readonly selectApp: (scope: string, appId: StudioAppId) => void;
  readonly openDocument: (scope: string, appId: StudioAppId, document: StudioDocument) => void;
  readonly clearDocument: (scope: string) => void;
  /** Points the session at a file the app already shows (after Save As), without reopening it. */
  readonly setDocument: (scope: string, document: StudioDocument) => void;
}

export const studioSession = (
  sessions: Readonly<Record<string, StudioSession>>,
  scope: string,
): StudioSession => sessions[scope] ?? DEFAULT_SESSION;

/** The surface id in a Studio tab's scope; null for the Studio window's. */
export function studioTabSurfaceId(scope: string): `studio:${string}` | null {
  const index = scope.lastIndexOf(TAB_SCOPE_SEPARATOR);
  const id = index < 0 ? "" : scope.slice(index + TAB_SCOPE_SEPARATOR.length);
  return id.startsWith("studio:") && id.length > "studio:".length
    ? (id as `studio:${string}`)
    : null;
}

/** The app a Studio tab shows; surface ids are unique, so its thread is not needed. */
export function studioTabAppId(
  sessions: Readonly<Record<string, StudioSession>>,
  surfaceId: string,
): StudioAppId {
  const suffix = `${TAB_SCOPE_SEPARATOR}${surfaceId}`;
  const scope = Object.keys(sessions).find((key) => key.endsWith(suffix));
  return studioSession(sessions, scope ?? "").appId;
}

export const useStudioStore = create<StudioStore>()(
  persist(
    (set) => ({
      sessions: {},
      selectApp: (scope, appId) =>
        set((state) => {
          const current = studioSession(state.sessions, scope);
          if (current.appId === appId) return state;
          // Another app cannot edit the open document.
          return {
            sessions: { ...state.sessions, [scope]: { ...current, appId, document: null } },
          };
        }),
      openDocument: (scope, appId, document) =>
        set((state) => {
          const current = studioSession(state.sessions, scope);
          return {
            sessions: {
              ...state.sessions,
              [scope]: { appId, document, openRequestId: current.openRequestId + 1 },
            },
          };
        }),
      clearDocument: (scope) =>
        set((state) => {
          const current = studioSession(state.sessions, scope);
          if (current.document === null) return state;
          return { sessions: { ...state.sessions, [scope]: { ...current, document: null } } };
        }),
      setDocument: (scope, document) =>
        set((state) => {
          const current = studioSession(state.sessions, scope);
          return { sessions: { ...state.sessions, [scope]: { ...current, document } } };
        }),
    }),
    {
      name: "thehub:studio:v1",
      version: 1,
      storage: createJSONStorage(() =>
        resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
      ),
      // Only the chosen app is remembered; a document reopens when someone asks for it.
      partialize: (state) => ({
        sessions: Object.fromEntries(
          Object.entries(state.sessions).map(([scope, session]) => [
            scope,
            { appId: session.appId },
          ]),
        ),
      }),
      merge: (persisted, current) => {
        const saved = (persisted as { readonly sessions?: unknown } | null | undefined)?.sessions;
        if (typeof saved !== "object" || saved === null) return current;
        const sessions: Record<string, StudioSession> = {};
        for (const [scope, value] of Object.entries(saved)) {
          const appId = (value as { readonly appId?: unknown } | null)?.appId;
          if (!isStudioAppId(appId)) continue;
          // Before multi-tab a thread had one session, under its bare key; the right-panel
          // migration gives that thread's tab the id `studio:<thread key>`.
          const tabScope =
            scope === STUDIO_WINDOW_SCOPE || scope.includes(TAB_SCOPE_SEPARATOR)
              ? scope
              : `${scope}${TAB_SCOPE_SEPARATOR}studio:${scope}`;
          sessions[tabScope] = { ...DEFAULT_SESSION, appId };
        }
        return { ...current, sessions };
      },
    },
  ),
);
