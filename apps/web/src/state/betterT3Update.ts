import { useSyncExternalStore } from "react";

/** Served by scripts/custom-frontend/service.ts. Only copies installed with get.sh have updates. */
const UPDATE_URL = "http://127.0.0.1:5734/frontend/update";
const POLL_MS = 30_000;

export interface BetterT3UpdateDetails {
  readonly changes: ReadonlyArray<string>;
  readonly url: string | null;
}

/** Matches `UpdateStatus` in scripts/custom-frontend/frontendDownload.ts. */
export interface BetterT3Update {
  /** A build that waits for the person. Installing it reloads the window. */
  readonly ready: BetterT3UpdateDetails | null;
  /** Better T3 for the T3 Code update on offer. `details` is null until its build is out. */
  readonly auto?: boolean;
  readonly target?: string;
  readonly app?: string;
  readonly next: {
    readonly downloaded?: boolean;
    readonly local?: boolean;
    readonly details: BetterT3UpdateDetails | null;
  } | null;
}

function createStore(nextAppVersion: string | null) {
  const listeners = new Set<() => void>();
  let update: BetterT3Update | null = null;
  let serialized = "";
  let interval: number | undefined;

  const load = async () => {
    const query = nextAppVersion ? `?app=${encodeURIComponent(nextAppVersion)}` : "";
    try {
      const response = await fetch(UPDATE_URL + query, { cache: "no-store" });
      // An older helper doesn't know this address yet.
      const text = response.ok ? await response.text() : "null";
      if (text === serialized) return;
      update = JSON.parse(text) as BetterT3Update | null;
      serialized = text;
    } catch {
      // The helper is restarting: what is known stays.
      return;
    }
    for (const listener of listeners) listener();
  };
  const onFocus = () => void load();

  return {
    load,
    read: () => update,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      if (listeners.size === 1) {
        void load();
        interval = window.setInterval(load, POLL_MS);
        window.addEventListener("focus", onFocus);
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size > 0) return;
        window.clearInterval(interval);
        window.removeEventListener("focus", onFocus);
      };
    },
  };
}

const stores = new Map<string | null, ReturnType<typeof createStore>>();
function storeFor(nextAppVersion: string | null) {
  let store = stores.get(nextAppVersion);
  if (!store) stores.set(nextAppVersion, (store = createStore(nextAppVersion)));
  return store;
}

const NOTHING = { read: () => null, subscribe: () => () => {} };

/** `nextAppVersion` is the T3 Code update on offer, if any. */
export function useBetterT3Update(nextAppVersion: string | null): BetterT3Update | null {
  const { read, subscribe } = window.desktopBridge ? storeFor(nextAppVersion) : NOTHING;
  return useSyncExternalStore(subscribe, read);
}

/** Installs the waiting build, after which the window reloads. Rejects with the reason if it can't. */
export async function installBetterT3Update(
  action: "install" | "standard" | "on" | "off" = "install",
): Promise<void> {
  const url =
    action === "standard"
      ? "http://127.0.0.1:5734/frontend/standard"
      : action === "install"
        ? UPDATE_URL
        : UPDATE_URL + "?auto=" + action;
  const response = await fetch(url, { method: "POST" });
  if (!response.ok) {
    const { error } = (await response.json()) as { readonly error: string };
    throw new Error(error);
  }
  await Promise.all([...stores.values()].map((store) => store.load()));
}
