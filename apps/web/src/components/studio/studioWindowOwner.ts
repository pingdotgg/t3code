import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { create } from "zustand";

import { resolveStorage, type StateStorage } from "../../lib/storage";

/** Which thread a dedicated Studio window is used with, and the threads it is shared with. */
export interface StudioWindowOwnership {
  readonly owner: ThreadId | null;
  /** Never holds the owner; empty while there is none. */
  readonly sharedWith: ReadonlyArray<ThreadId>;
}

export const UNOWNED: StudioWindowOwnership = { owner: null, sharedWith: [] };

/**
 * One record per window id. Written only by the opener, before the window exists, and then by the
 * window itself, each time straight to storage: no page keeps a copy that could overwrite another's.
 */
const STORAGE_KEY = "thehub:studio-windows:v1";
/** Closed windows leave their record behind; keep only the most recently changed ones. */
const MAX_REMEMBERED_WINDOWS = 20;

interface StoredWindow {
  readonly environmentId: string;
  readonly owner: string | null;
  readonly sharedWith: ReadonlyArray<string>;
  readonly at: number;
}

const defaultStorage = (): StateStorage =>
  resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined);

function readAll(storage: StateStorage): Record<string, StoredWindow> {
  try {
    const raw = storage.getItem(STORAGE_KEY);
    const parsed: unknown = typeof raw === "string" ? JSON.parse(raw) : null;
    return typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, StoredWindow>)
      : {};
  } catch {
    return {};
  }
}

const isIdList = (value: unknown): value is ReadonlyArray<string> =>
  Array.isArray(value) && value.every((item) => typeof item === "string" && item !== "");

/** The window's stored ownership; unowned when none is stored or it names another environment. */
export function readStudioWindowOwnership(
  windowId: string,
  environmentId: EnvironmentId,
  storage: StateStorage = defaultStorage(),
): StudioWindowOwnership {
  const stored = readAll(storage)[windowId];
  if (
    stored?.environmentId !== environmentId ||
    typeof stored.owner !== "string" ||
    stored.owner === "" ||
    !isIdList(stored.sharedWith)
  )
    return UNOWNED;
  const owner = stored.owner as ThreadId;
  return {
    owner,
    sharedWith: (stored.sharedWith as ReadonlyArray<ThreadId>).filter((id) => id !== owner),
  };
}

export function writeStudioWindowOwnership(
  windowId: string,
  environmentId: EnvironmentId,
  ownership: StudioWindowOwnership,
  storage: StateStorage = defaultStorage(),
  now = Date.now(),
): void {
  const all = {
    ...readAll(storage),
    [windowId]: { environmentId, ...ownership, at: now } satisfies StoredWindow,
  };
  const kept = Object.entries(all)
    .toSorted(([, left], [, right]) => (right.at ?? 0) - (left.at ?? 0))
    .slice(0, MAX_REMEMBERED_WINDOWS);
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(kept)));
  } catch {
    // Storage full or unavailable: the window keeps its ownership until it reloads.
  }
}

/** A new owner starts with nobody shared, as a new thread tab does. */
export const withStudioWindowOwner = (owner: ThreadId | null): StudioWindowOwnership => ({
  owner,
  sharedWith: [],
});

export function withStudioWindowSharedWith(
  ownership: StudioWindowOwnership,
  threadId: ThreadId,
): StudioWindowOwnership {
  if (ownership.owner === null || ownership.owner === threadId) return ownership;
  if (ownership.sharedWith.includes(threadId)) return ownership;
  return { ...ownership, sharedWith: [...ownership.sharedWith, threadId] };
}

export const withoutStudioWindowSharedWith = (
  ownership: StudioWindowOwnership,
  threadId: ThreadId,
): StudioWindowOwnership => ({
  ...ownership,
  sharedWith: ownership.sharedWith.filter((id) => id !== threadId),
});

interface StudioWindowOwnerStore extends StudioWindowOwnership {
  readonly windowId: string | null;
  readonly environmentId: EnvironmentId | null;
  /** Called once by the window's route, from its URL. */
  readonly load: (windowId: string, environmentId: EnvironmentId) => void;
  readonly setOwner: (owner: ThreadId | null) => void;
  readonly share: (threadId: ThreadId) => void;
  readonly unshare: (threadId: ThreadId) => void;
}

/** This page's Studio window ownership; only the dedicated window's page loads one. */
export const useStudioWindowOwnerStore = create<StudioWindowOwnerStore>()((set, get) => {
  const update = (next: (current: StudioWindowOwnership) => StudioWindowOwnership) => {
    const { windowId, environmentId, owner, sharedWith } = get();
    if (windowId === null || environmentId === null) return;
    const ownership = next({ owner, sharedWith });
    writeStudioWindowOwnership(windowId, environmentId, ownership);
    set(ownership);
  };
  return {
    ...UNOWNED,
    windowId: null,
    environmentId: null,
    load: (windowId, environmentId) =>
      set({ windowId, environmentId, ...readStudioWindowOwnership(windowId, environmentId) }),
    setOwner: (owner) => update(() => withStudioWindowOwner(owner)),
    share: (threadId) => update((current) => withStudioWindowSharedWith(current, threadId)),
    unshare: (threadId) => update((current) => withoutStudioWindowSharedWith(current, threadId)),
  };
});
