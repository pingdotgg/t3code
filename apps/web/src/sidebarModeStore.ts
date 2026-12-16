import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import {
  APP_SECTIONS,
  isAppSectionAvailable,
  appSectionForPath,
  isAppModalPage,
  isShellLessPage,
  isSidebarUtilityPage,
  type AppSection,
} from "./components/sidebar/mainAppLocation";
import { announceSidebarMode } from "./lib/accessibilityAnnouncements";
import { resolveStorage } from "./lib/storage";

export interface PerModeSidebarUiState {
  /** Ephemeral (in-memory only): restored synchronously on mode switch. */
  readonly scrollTop: number;
  readonly searchQuery: string;
  readonly lastFocusedRowId: string | null;
}

export interface SidebarModeState {
  /** Persisted per window/environment: trucode:sidebar-mode:v1 */
  readonly mode: AppSection;
  /** Ephemeral per-mode UI state kept across switches in this session. */
  readonly byMode: Readonly<Record<AppSection, PerModeSidebarUiState>>;
  readonly setMode: (mode: AppSection) => void;
  readonly setScrollTop: (mode: AppSection, scrollTop: number) => void;
  readonly setSearchQuery: (mode: AppSection, query: string) => void;
  readonly setLastFocusedRowId: (mode: AppSection, rowId: string | null) => void;
}

const EMPTY_MODE_UI_STATE: PerModeSidebarUiState = {
  scrollTop: 0,
  searchQuery: "",
  lastFocusedRowId: null,
};

function createInitialByMode(): Readonly<Record<AppSection, PerModeSidebarUiState>> {
  return {
    code: { ...EMPTY_MODE_UI_STATE },
    messaging: { ...EMPTY_MODE_UI_STATE },
    bots: { ...EMPTY_MODE_UI_STATE },
    extension: { ...EMPTY_MODE_UI_STATE },
  };
}

let readCurrentScrollTop: (() => number) | null = null;
let openSidebarHandler: (() => void) | null = null;
let focusSidebarListHandler: ((mode: AppSection) => void) | null = null;
let focusSidebarSearchHandler: (() => void) | null = null;

/** Lets Sidebar snapshot the active scroll viewport synchronously before a mode switch. */
export function registerSidebarScrollReader(reader: () => number): () => void {
  readCurrentScrollTop = reader;
  return () => {
    if (readCurrentScrollTop === reader) readCurrentScrollTop = null;
  };
}

/** Lets AppSidebarLayout expose expanding a collapsed sidebar for Mod+Alt+1/2/3. */
export function registerSidebarOpenHandler(handler: () => void): () => void {
  openSidebarHandler = handler;
  return () => {
    if (openSidebarHandler === handler) openSidebarHandler = null;
  };
}

/** Lets Sidebar focus the active mode's list container after keyboard mode switches. */
export function registerSidebarListFocusHandler(handler: (mode: AppSection) => void): () => void {
  focusSidebarListHandler = handler;
  return () => {
    if (focusSidebarListHandler === handler) focusSidebarListHandler = null;
  };
}

/** Lets Sidebar focus the active mode's Zone 3 search input for Mod+Alt+F. */
export function registerSidebarSearchFocusHandler(handler: () => void): () => void {
  focusSidebarSearchHandler = handler;
  return () => {
    if (focusSidebarSearchHandler === handler) focusSidebarSearchHandler = null;
  };
}

/** Expands the sidebar if collapsed and focuses the active mode's Zone 3 search input. */
export function focusSidebarSearch(options?: { readonly openSidebar?: boolean }): void {
  if (options?.openSidebar) {
    openSidebarHandler?.();
  }
  focusSidebarSearchHandler?.();
}

export const useSidebarModeStore = create<SidebarModeState>()(
  persist(
    (set) => ({
      mode: "code",
      byMode: createInitialByMode(),
      setMode: (mode) =>
        set((state) => {
          if (state.mode === mode) return state;
          const outgoingScrollTop = readCurrentScrollTop?.();
          const byMode =
            outgoingScrollTop !== undefined &&
            outgoingScrollTop !== state.byMode[state.mode].scrollTop
              ? {
                  ...state.byMode,
                  [state.mode]: {
                    ...state.byMode[state.mode],
                    scrollTop: outgoingScrollTop,
                  },
                }
              : state.byMode;
          return { mode, byMode };
        }),
      setScrollTop: (mode, scrollTop) =>
        set((state) => {
          if (state.byMode[mode].scrollTop === scrollTop) return state;
          return {
            byMode: {
              ...state.byMode,
              [mode]: { ...state.byMode[mode], scrollTop },
            },
          };
        }),
      setSearchQuery: (mode, searchQuery) =>
        set((state) => {
          if (state.byMode[mode].searchQuery === searchQuery) return state;
          return {
            byMode: {
              ...state.byMode,
              [mode]: { ...state.byMode[mode], searchQuery },
            },
          };
        }),
      setLastFocusedRowId: (mode, lastFocusedRowId) =>
        set((state) => {
          if (state.byMode[mode].lastFocusedRowId === lastFocusedRowId) return state;
          return {
            byMode: {
              ...state.byMode,
              [mode]: { ...state.byMode[mode], lastFocusedRowId },
            },
          };
        }),
    }),
    {
      name: "trucode:sidebar-mode:v1",
      version: 1,
      storage: createJSONStorage(() =>
        resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
      ),
      partialize: (state) => ({ mode: state.mode }),
      merge: (persisted, current) => {
        const candidate = (persisted as { readonly mode?: unknown } | null | undefined)?.mode;
        const found = APP_SECTIONS.find((section) => section === candidate);
        const mode = found !== undefined && isAppSectionAvailable(found) ? found : current.mode;
        return { ...current, mode };
      },
    },
  ),
);

/** Switches only the sidebar lens without navigating the main workspace. */
export function activateSidebarMode(
  mode: AppSection,
  options?: {
    readonly openSidebar?: boolean;
    readonly focusList?: boolean;
  },
): void {
  const previous = useSidebarModeStore.getState().mode;
  if (options?.openSidebar) {
    openSidebarHandler?.();
  }
  useSidebarModeStore.getState().setMode(mode);
  if (previous !== mode) {
    announceSidebarMode(mode);
  }
  if (options?.focusList) {
    focusSidebarListHandler?.(mode);
  }
}

export function syncSidebarModeForSection(section: AppSection): void {
  useSidebarModeStore.getState().setMode(section);
}

/** Syncs the sidebar mode on external deep links, leaving modal/utility pages untouched. */
export function syncSidebarModeForPath(pathname: string): void {
  const cleanPath = pathname.split(/[?#]/, 1)[0] ?? "";
  if (
    cleanPath === "" ||
    cleanPath === "/welcome" ||
    isAppModalPage(cleanPath) ||
    isShellLessPage(cleanPath) ||
    isSidebarUtilityPage(cleanPath)
  ) {
    return;
  }
  useSidebarModeStore.getState().setMode(appSectionForPath(cleanPath));
}
