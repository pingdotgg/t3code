import { createWhatsNew, type WhatsNewRequest } from "@t3tools/client-runtime/whats-new";
import { Atom } from "effect/reactivity";

import { APP_VERSION, WHATS_NEW_URL } from "./branding";
import { isElectron } from "./env";
import { appAtomRegistry } from "./rpc/atomRegistry";
import { useServerConfigs } from "./state/entities";
import { usePrimaryEnvironmentId } from "./state/environments";

const WHATS_NEW_LAST_SEEN_KEY = "t3:whats-new:last-seen:v1";
export const WHATS_NEW_AFTER_UPDATES_KEY = "t3:whats-new:after-updates:v1";
const MANIFEST_CACHE_KEY = "t3:whats-new:manifest:v1";

export interface WhatsNewDialogRequest extends WhatsNewRequest {
  readonly onPresented: () => void;
}

export const whatsNewDialogAtom = Atom.make<WhatsNewDialogRequest | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("whats-new:dialog"),
);

export function closeWhatsNewDialog(): void {
  appAtomRegistry.set(whatsNewDialogAtom, null);
}

function readStorage(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {}
}

/** An administrator who turns updates off also turns these fetches off. `known` waits for the policy. */
export function useWhatsNewPolicy(): { readonly known: boolean; readonly off: boolean } {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const serverConfigs = useServerConfigs();
  const config = primaryEnvironmentId === null ? null : serverConfigs.get(primaryEnvironmentId);
  return {
    known: config !== undefined,
    off: config?.managedPolicy?.limits?.updates?.mode === "off",
  };
}

export function readWhatsNewLastSeen(): string | null {
  return readStorage(WHATS_NEW_LAST_SEEN_KEY);
}

export const whatsNew = createWhatsNew({
  url: WHATS_NEW_URL,
  surface: isElectron ? "desktop" : "web",
  registry: appAtomRegistry,
  version: () => APP_VERSION,
  present: (request, onPresented) =>
    appAtomRegistry.set(whatsNewDialogAtom, { ...request, onPresented }),
  record: () => writeStorage(WHATS_NEW_LAST_SEEN_KEY, APP_VERSION),
  cache: {
    read: () => readStorage(MANIFEST_CACHE_KEY),
    write: (text) => writeStorage(MANIFEST_CACHE_KEY, text),
  },
});
