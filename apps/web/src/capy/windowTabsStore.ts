import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { resolveStorage } from "../lib/storage";
import { randomUUID } from "../lib/utils";

/**
 * Capy-style window tabs. Each tab remembers the route it last showed, so switching tabs
 * restores the thread, list or settings page that tab was on. Tabs are a client-side view
 * concept: they hold no thread state of their own.
 */
export interface WindowTab {
  readonly id: string;
  readonly href: string;
}

interface WindowTabsState {
  readonly tabs: ReadonlyArray<WindowTab>;
  readonly activeId: string | null;
  /** Point the active tab at the route the app is showing (creates the first tab). */
  readonly syncActive: (href: string) => void;
  readonly activate: (id: string) => string | null;
  /** Opens a tab and returns the href to navigate to. */
  readonly openTab: (href: string) => string;
  /** Closes a tab and returns the href the window should show next, if the active tab closed. */
  readonly closeTab: (id: string) => string | null;
  readonly moveTab: (fromId: string, toId: string) => void;
}

const MAX_TABS = 24;

export const useWindowTabsStore = create<WindowTabsState>()(
  persist(
    (set, get) => ({
      tabs: [],
      activeId: null,
      syncActive: (href) => {
        const { tabs, activeId } = get();
        const active = tabs.find((tab) => tab.id === activeId);
        if (!active) {
          // The window shows a route that no tab owns: reuse a tab already on it, or adopt it.
          const existing = tabs.find((tab) => tab.href === href);
          if (existing) {
            set({ activeId: existing.id });
            return;
          }
          const tab = { id: randomUUID(), href };
          set({ tabs: [...tabs, tab].slice(-MAX_TABS), activeId: tab.id });
          return;
        }
        if (active.href === href) return;
        set({ tabs: tabs.map((tab) => (tab.id === active.id ? { ...tab, href } : tab)) });
      },
      activate: (id) => {
        const tab = get().tabs.find((candidate) => candidate.id === id);
        if (!tab) return null;
        set({ activeId: id });
        return tab.href;
      },
      openTab: (href) => {
        const tab = { id: randomUUID(), href };
        set((state) => ({ tabs: [...state.tabs, tab].slice(-MAX_TABS), activeId: tab.id }));
        return href;
      },
      closeTab: (id) => {
        const { tabs, activeId } = get();
        const index = tabs.findIndex((tab) => tab.id === id);
        if (index === -1) return null;
        const remaining = tabs.filter((tab) => tab.id !== id);
        if (id !== activeId) {
          set({ tabs: remaining });
          return null;
        }
        const next = remaining[Math.min(index, remaining.length - 1)] ?? null;
        set({ tabs: remaining, activeId: next?.id ?? null });
        return next?.href ?? "/";
      },
      moveTab: (fromId, toId) => {
        const tabs = [...get().tabs];
        const from = tabs.findIndex((tab) => tab.id === fromId);
        const to = tabs.findIndex((tab) => tab.id === toId);
        if (from === -1 || to === -1 || from === to) return;
        const [moved] = tabs.splice(from, 1);
        tabs.splice(to, 0, moved!);
        set({ tabs });
      },
    }),
    {
      name: "capy:window-tabs:v1",
      storage: createJSONStorage(() =>
        resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
      ),
      partialize: (state) => ({ tabs: state.tabs, activeId: state.activeId }),
    },
  ),
);

export type WindowTabRoute =
  | { readonly kind: "thread"; readonly environmentId: string; readonly threadId: string }
  | { readonly kind: "draft" }
  | { readonly kind: "page"; readonly page: CapyPage };

export type CapyPage =
  | "threads"
  | "issues"
  | "pull-requests"
  | "automations"
  | "explore"
  | "drive"
  | "memory"
  | "settings"
  | "usage"
  | "projects"
  | "other";

const PAGE_PREFIXES: ReadonlyArray<readonly [string, CapyPage]> = [
  ["threads", "threads"],
  ["issues", "issues"],
  ["pull-requests", "pull-requests"],
  ["workflows", "automations"],
  ["automations", "automations"],
  ["explore", "explore"],
  ["drive", "drive"],
  ["memory", "memory"],
  ["settings", "settings"],
  ["usage", "usage"],
  ["projects", "projects"],
];

export function parseWindowTabRoute(href: string): WindowTabRoute {
  const pathname = href.split(/[?#]/)[0] ?? "/";
  const parts = pathname.split("/").filter(Boolean);
  if (parts.length === 0 || parts[0] === "draft" || parts[0] === "new") return { kind: "draft" };
  const page = PAGE_PREFIXES.find(([prefix]) => parts[0] === prefix);
  if (page) return { kind: "page", page: page[1] };
  if (parts.length === 2) {
    try {
      return {
        kind: "thread",
        environmentId: decodeURIComponent(parts[0]!),
        threadId: decodeURIComponent(parts[1]!),
      };
    } catch {
      return { kind: "page", page: "other" };
    }
  }
  return { kind: "page", page: "other" };
}
