import { createWhatsNew, type WhatsNewRequest } from "@t3tools/client-runtime/whats-new";
import * as Atom from "effect/reactivity/Atom";

import { APP_VERSION, WHATS_NEW_URL } from "./branding";
import { isElectron } from "./env";
import { appAtomRegistry } from "./rpc/atomRegistry";
import { useServerConfigs } from "./state/entities";
import { usePrimaryEnvironmentId } from "./state/environments";
import { expectsPrimaryEnvironment } from "./state/shell";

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

export function useWhatsNewAllowed(): boolean {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const serverConfigs = useServerConfigs();
  if (WHATS_NEW_URL === null) return false;
  if (primaryEnvironmentId === null) return !expectsPrimaryEnvironment();
  const config = serverConfigs.get(primaryEnvironmentId);
  return config !== undefined && config.managedPolicy?.limits?.updates?.mode !== "off";
}

export function readWhatsNewLastSeen(): string | null {
  return readStorage(WHATS_NEW_LAST_SEEN_KEY);
}

export const whatsNew = createWhatsNew({
  url: WHATS_NEW_URL,
  surface: isElectron ? "desktop" : "web",
  registry: appAtomRegistry,
  version: () => APP_VERSION,
  present(request, onPresented) {
    // About can request the same release while the automatic dialog is still loading.
    const current = appAtomRegistry.get(whatsNewDialogAtom);
    if (current && current.entries[0]?.version === request.entries[0]?.version) return;
    appAtomRegistry.set(whatsNewDialogAtom, { ...request, onPresented });
  },
  record: (version) => writeStorage(WHATS_NEW_LAST_SEEN_KEY, version ?? APP_VERSION),
  cache: {
    read: () => readStorage(MANIFEST_CACHE_KEY),
    write: (text) => writeStorage(MANIFEST_CACHE_KEY, text),
  },
});
