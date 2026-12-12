import { use, useSyncExternalStore } from "react";

import { OwnerWindowContext } from "../lib/ownerWindow";

const BREAKPOINTS = {
  "2xl": 1536,
  "3xl": 1600,
  "4xl": 2000,
  lg: 1024,
  md: 768,
  sm: 640,
  xl: 1280,
} as const;

type Breakpoint = keyof typeof BREAKPOINTS;

type BreakpointQuery = Breakpoint | `max-${Breakpoint}` | `${Breakpoint}:max-${Breakpoint}`;

function resolveMin(value: Breakpoint | number): string {
  const px = typeof value === "number" ? value : BREAKPOINTS[value];
  return `(min-width: ${px}px)`;
}

function resolveMax(value: Breakpoint | number): string {
  const px = typeof value === "number" ? value : BREAKPOINTS[value];
  return `(max-width: ${px - 1}px)`;
}

function parseQuery(query: BreakpointQuery | MediaQueryInput | (string & {})): string {
  if (typeof query !== "string") {
    const parts: string[] = [];
    if (query.min != null) parts.push(resolveMin(query.min));
    if (query.max != null) parts.push(resolveMax(query.max));
    if (query.pointer === "coarse") parts.push("(pointer: coarse)");
    if (query.pointer === "fine") parts.push("(pointer: fine)");
    if (parts.length === 0) return "(min-width: 0px)";
    return parts.join(" and ");
  }

  if (query.startsWith("(")) return query;

  const parts: string[] = [];
  for (const segment of query.split(":")) {
    if (segment.startsWith("max-")) {
      const bp = segment.slice(4);
      if (bp in BREAKPOINTS) parts.push(resolveMax(bp as Breakpoint));
    } else if (segment in BREAKPOINTS) {
      parts.push(resolveMin(segment as Breakpoint));
    }
  }

  return parts.length > 0 ? parts.join(" and ") : query;
}

function getServerSnapshot(): boolean {
  return false;
}

interface SharedMediaQueryEntry {
  readonly mql: MediaQueryList;
  readonly listeners: Set<() => void>;
  readonly onChange: () => void;
}

const sharedMediaQueries = new WeakMap<
  typeof window.matchMedia,
  Map<string, SharedMediaQueryEntry>
>();

function subscribeMediaQuery(
  view: Window | null,
  mediaQuery: string,
  callback: () => void,
): () => void {
  if (!view) return () => {};
  const matchMedia = view.matchMedia;
  let byQuery = sharedMediaQueries.get(matchMedia);
  if (!byQuery) {
    byQuery = new Map();
    sharedMediaQueries.set(matchMedia, byQuery);
  }
  let entry = byQuery.get(mediaQuery);
  if (!entry) {
    const mql = matchMedia.call(view, mediaQuery);
    const listeners = new Set<() => void>();
    const onChange = () => {
      for (const listener of Array.from(listeners)) listener();
    };
    mql.addEventListener("change", onChange);
    entry = { mql, listeners, onChange };
    byQuery.set(mediaQuery, entry);
  }
  entry.listeners.add(callback);
  return () => {
    entry.listeners.delete(callback);
    if (entry.listeners.size === 0) {
      entry.mql.removeEventListener("change", entry.onChange);
      if (byQuery.get(mediaQuery) === entry) byQuery.delete(mediaQuery);
    }
  };
}

function getMediaQuerySnapshot(view: Window | null, mediaQuery: string): boolean {
  if (!view) return false;
  const matchMedia = view.matchMedia;
  const existing = sharedMediaQueries.get(matchMedia)?.get(mediaQuery);
  if (existing) return existing.mql.matches;
  return matchMedia.call(view, mediaQuery).matches;
}

export type MediaQueryInput = {
  min?: Breakpoint | number;
  max?: Breakpoint | number;
  pointer?: "coarse" | "fine";
};

/** Matches against the window that shows the caller, so a thread pop-out follows its own size. */
export function useMediaQuery(query: BreakpointQuery | MediaQueryInput | (string & {})): boolean {
  const mediaQuery = parseQuery(query);
  const view = use(OwnerWindowContext) ?? (typeof window === "undefined" ? null : window);
  const subscribe = (callback: () => void) => subscribeMediaQuery(view, mediaQuery, callback);
  const getSnapshot = () => getMediaQuerySnapshot(view, mediaQuery);

  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}
