import type { StudioAppId } from "@t3tools/contracts/studio";

/** Matches the relay's cap (`STUDIO_APP_STORAGE_MAX_CHARS` in apps/server/src/studio/studioRelay.ts). */
const STUDIO_APP_STORAGE_MAX_CHARS = 256 * 1024;

export interface StudioAppStorage {
  read: () => Record<string, string>;
  /** Replaces the app's items; refuses anything that is not string to string or is over the cap. */
  write: (items: unknown) => boolean;
}

const storageKey = (appId: StudioAppId) => `t3code:studio-app-storage:${appId}`;

function stringItems(value: unknown): Record<string, string> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const items: Record<string, string> = {};
  let size = 0;
  for (const [key, item] of Object.entries(value)) {
    if (typeof item !== "string") return null;
    size += key.length + item.length;
    if (size > STUDIO_APP_STORAGE_MAX_CHARS) return null;
    items[key] = item;
  }
  return items;
}

/**
 * A Studio app's `localStorage`, kept in the Hub's own storage per app: the app's sandboxed page
 * has none, and its relay reads and writes through this. One app never sees another's items.
 */
export function studioAppStorage(
  appId: StudioAppId,
  storage: Pick<Storage, "getItem" | "setItem"> | null = globalThis.localStorage ?? null,
): StudioAppStorage {
  return {
    read: () => {
      try {
        const raw = storage?.getItem(storageKey(appId));
        return (raw && stringItems(JSON.parse(raw))) || {};
      } catch {
        return {};
      }
    },
    write: (value) => {
      const items = stringItems(value);
      if (items === null || storage === null) return false;
      try {
        storage.setItem(storageKey(appId), JSON.stringify(items));
        return true;
      } catch {
        return false;
      }
    },
  };
}
