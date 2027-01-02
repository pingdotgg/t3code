import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  ThreadId,
  type DesktopPopoutWindowKind,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { isElectron } from "~/env";
import { resolveStorage } from "~/lib/storage";

export interface PopoutWindowEntry {
  readonly open: boolean;
  readonly pinnedRef: ScopedThreadRef | null;
  readonly lastActiveRef: ScopedThreadRef | null;
}

export interface PopoutStoreState {
  readonly rightPanel: PopoutWindowEntry;
  readonly terminalDrawer: PopoutWindowEntry;
  readonly setActiveContext: (kind: DesktopPopoutWindowKind, ref: ScopedThreadRef | null) => void;
  readonly setOpen: (kind: DesktopPopoutWindowKind, open: boolean) => void;
  readonly togglePin: (kind: DesktopPopoutWindowKind) => void;
  readonly setPinnedRef: (kind: DesktopPopoutWindowKind, ref: ScopedThreadRef | null) => void;
  readonly retargetThreadRef: (from: ScopedThreadRef, to: ScopedThreadRef) => void;
  readonly resetForTests: () => void;
}

const POPOUT_STORAGE_KEY = "t3code:desktop-popout-windows:v1";

const INITIAL_ENTRY: PopoutWindowEntry = {
  open: false,
  pinnedRef: null,
  lastActiveRef: null,
};

function sameRef(left: ScopedThreadRef | null, right: ScopedThreadRef | null): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return scopedThreadKey(left) === scopedThreadKey(right);
}

function decodeScopedThreadRef(value: unknown): ScopedThreadRef | null {
  if (typeof value !== "object" || value === null) return null;
  const candidate = value as { environmentId?: unknown; threadId?: unknown };
  if (
    typeof candidate.environmentId !== "string" ||
    candidate.environmentId.trim().length === 0 ||
    typeof candidate.threadId !== "string" ||
    candidate.threadId.trim().length === 0
  ) {
    return null;
  }
  return scopeThreadRef(
    EnvironmentId.make(candidate.environmentId),
    ThreadId.make(candidate.threadId),
  );
}

function decodePersistedEntry(value: unknown): PopoutWindowEntry {
  if (typeof value !== "object" || value === null) return INITIAL_ENTRY;
  const record = value as { pinnedRef?: unknown; lastActiveRef?: unknown };
  return {
    open: false,
    pinnedRef: decodeScopedThreadRef(record.pinnedRef),
    lastActiveRef: decodeScopedThreadRef(record.lastActiveRef),
  };
}

function keyOf(kind: DesktopPopoutWindowKind): "rightPanel" | "terminalDrawer" {
  return kind === "right-panel" ? "rightPanel" : "terminalDrawer";
}

export function selectPopoutWindowEntry(
  state: Pick<PopoutStoreState, "rightPanel" | "terminalDrawer">,
  kind: DesktopPopoutWindowKind,
): PopoutWindowEntry {
  return kind === "right-panel" ? state.rightPanel : state.terminalDrawer;
}

export function selectEffectivePopoutRef(
  state: Pick<PopoutStoreState, "rightPanel" | "terminalDrawer">,
  kind: DesktopPopoutWindowKind,
): ScopedThreadRef | null {
  const entry = selectPopoutWindowEntry(state, kind);
  return entry.pinnedRef ?? entry.lastActiveRef;
}

export function selectIsPopoutPinned(
  state: Pick<PopoutStoreState, "rightPanel" | "terminalDrawer">,
  kind: DesktopPopoutWindowKind,
): boolean {
  return selectPopoutWindowEntry(state, kind).pinnedRef !== null;
}

export function selectIsPoppedOutForRef(
  state: Pick<PopoutStoreState, "rightPanel" | "terminalDrawer">,
  kind: DesktopPopoutWindowKind,
  ref: ScopedThreadRef | null,
): boolean {
  if (!isElectron || ref === null) return false;
  const entry = selectPopoutWindowEntry(state, kind);
  if (!entry.open) return false;
  const effective = entry.pinnedRef ?? entry.lastActiveRef;
  return effective !== null && scopedThreadKey(effective) === scopedThreadKey(ref);
}

export function selectPoppedOutThreadKey(
  state: Pick<PopoutStoreState, "rightPanel" | "terminalDrawer">,
  kind: DesktopPopoutWindowKind,
): string | null {
  if (!isElectron) return null;
  const entry = selectPopoutWindowEntry(state, kind);
  if (!entry.open) return null;
  const effective = entry.pinnedRef ?? entry.lastActiveRef;
  return effective ? scopedThreadKey(effective) : null;
}

export const usePopoutStore = create<PopoutStoreState>()(
  persist(
    (set) => ({
      rightPanel: INITIAL_ENTRY,
      terminalDrawer: INITIAL_ENTRY,
      setActiveContext: (kind, ref) => {
        if (ref === null) return;
        const field = keyOf(kind);
        set((state) => {
          const current = state[field];
          if (sameRef(current.lastActiveRef, ref)) return state;
          return { [field]: { ...current, lastActiveRef: ref } };
        });
      },
      setOpen: (kind, open) => {
        const field = keyOf(kind);
        set((state) => {
          const current = state[field];
          if (current.open === open) return state;
          return { [field]: { ...current, open } };
        });
      },
      togglePin: (kind) => {
        const field = keyOf(kind);
        set((state) => {
          const current = state[field];
          if (current.pinnedRef !== null) {
            return { [field]: { ...current, pinnedRef: null } };
          }
          const effective = current.lastActiveRef;
          if (!effective) return state;
          return { [field]: { ...current, pinnedRef: effective } };
        });
      },
      setPinnedRef: (kind, ref) => {
        const field = keyOf(kind);
        set((state) => {
          const current = state[field];
          if (sameRef(current.pinnedRef, ref)) return state;
          return { [field]: { ...current, pinnedRef: ref } };
        });
      },
      retargetThreadRef: (from, to) => {
        if (sameRef(from, to)) return;
        set((state) => {
          const updateEntry = (entry: PopoutWindowEntry): PopoutWindowEntry => {
            const nextPinned = sameRef(entry.pinnedRef, from) ? to : entry.pinnedRef;
            const nextActive = sameRef(entry.lastActiveRef, from) ? to : entry.lastActiveRef;
            if (nextPinned === entry.pinnedRef && nextActive === entry.lastActiveRef) return entry;
            return { ...entry, pinnedRef: nextPinned, lastActiveRef: nextActive };
          };
          const nextRight = updateEntry(state.rightPanel);
          const nextTerminal = updateEntry(state.terminalDrawer);
          if (nextRight === state.rightPanel && nextTerminal === state.terminalDrawer) return state;
          return { rightPanel: nextRight, terminalDrawer: nextTerminal };
        });
      },
      resetForTests: () =>
        set({
          rightPanel: INITIAL_ENTRY,
          terminalDrawer: INITIAL_ENTRY,
        }),
    }),
    {
      name: POPOUT_STORAGE_KEY,
      storage: createJSONStorage(() =>
        resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
      ),
      partialize: (state) => ({
        rightPanel: {
          pinnedRef: state.rightPanel.pinnedRef,
          lastActiveRef: state.rightPanel.lastActiveRef,
        },
        terminalDrawer: {
          pinnedRef: state.terminalDrawer.pinnedRef,
          lastActiveRef: state.terminalDrawer.lastActiveRef,
        },
      }),
      merge: (persisted, current) => {
        if (typeof persisted !== "object" || persisted === null) return current;
        const record = persisted as { rightPanel?: unknown; terminalDrawer?: unknown };
        return {
          ...current,
          rightPanel: decodePersistedEntry(record.rightPanel),
          terminalDrawer: decodePersistedEntry(record.terminalDrawer),
        };
      },
    },
  ),
);
