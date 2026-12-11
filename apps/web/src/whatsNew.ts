import {
  latestWhatsNewEntry,
  parseWhatsNewManifest,
  withoutShownWhatsNewEntries,
  type WhatsNewEntry,
  type WhatsNewManifest,
  type WhatsNewSurface,
} from "@t3tools/shared/whatsNew";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";

import { APP_VERSION } from "./branding";
import { isElectron } from "./env";
import { appAtomRegistry } from "./rpc/atomRegistry";
import { useServerConfigs } from "./state/entities";
import { usePrimaryEnvironmentId } from "./state/environments";
import { PERSISTED_STATE_KEY } from "./uiStateStore";

export const WHATS_NEW_SURFACE: WhatsNewSurface = isElectron ? "desktop" : "web";

const WHATS_NEW_LAST_SEEN_KEY = "t3:whats-new:last-seen:v1";
export const WHATS_NEW_AFTER_UPDATES_KEY = "t3:whats-new:after-updates:v1";
const MANIFEST_CACHE_KEY = "t3:whats-new:manifest:v1";

export interface WhatsNewDialogRequest {
  readonly entries: ReadonlyArray<WhatsNewEntry>;
  readonly truncated: boolean;
  readonly releasesUrl: string;
}

export const whatsNewDialogAtom = Atom.make<WhatsNewDialogRequest | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("whats-new:dialog"),
);

export function openWhatsNewDialog(request: WhatsNewDialogRequest): void {
  appAtomRegistry.set(whatsNewDialogAtom, request);
}

export function closeWhatsNewDialog(): void {
  appAtomRegistry.set(whatsNewDialogAtom, null);
}

/** The automatic announcement waiting for a free moment. */
export const whatsNewPendingAtom = Atom.make<WhatsNewDialogRequest | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("whats-new:pending"),
);

export function setPendingWhatsNew(request: WhatsNewDialogRequest | null): void {
  appAtomRegistry.set(whatsNewPendingAtom, request);
}

/** Opens entries from Settings; they leave the automatic queue, which counts as seen once empty. */
export function showWhatsNewByHand(request: WhatsNewDialogRequest): void {
  const pending = appAtomRegistry.get(whatsNewPendingAtom);
  const rest = pending && withoutShownWhatsNewEntries(pending, request.entries);
  setPendingWhatsNew(pending && rest && { ...pending, ...rest });
  const seen = pending
    ? rest === null
    : request.entries.some((entry) => entry.version === APP_VERSION);
  if (seen) markWhatsNewSeen();
  openWhatsNewDialog(request);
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

/**
 * Read at startup, before this session persists any sidebar state: an install upgrading to the
 * first build with this feature has no last-seen yet but already has its sidebar state.
 */
export const WHATS_NEW_EXISTING_INSTALL = readStorage(PERSISTED_STATE_KEY) !== null;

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

export function markWhatsNewSeen(): void {
  writeStorage(WHATS_NEW_LAST_SEEN_KEY, APP_VERSION);
}

function cachedManifest(url: string): WhatsNewManifest | undefined {
  const text = readStorage(MANIFEST_CACHE_KEY);
  return text === null ? undefined : Option.getOrUndefined(parseWhatsNewManifest(text, url));
}

let launchFetch: Promise<WhatsNewManifest | undefined> | undefined;

/** One successful fetch per launch. A failure yields undefined, and the next call tries again. */
export function fetchWhatsNewManifest(url: string): Promise<WhatsNewManifest | undefined> {
  launchFetch ??= fetch(url, { credentials: "omit" })
    .then(async (response) => {
      if (!response.ok) return undefined;
      const text = await response.text();
      const manifest = Option.getOrUndefined(parseWhatsNewManifest(text, url));
      if (manifest) writeStorage(MANIFEST_CACHE_KEY, text);
      return manifest;
    })
    .catch(() => undefined)
    .then((manifest) => {
      if (manifest === undefined) launchFetch = undefined;
      return manifest;
    });
  return launchFetch;
}

/** The latest release's entry, from the network or the last good copy. */
export async function loadLatestWhatsNew(url: string): Promise<WhatsNewDialogRequest | undefined> {
  const manifest = (await fetchWhatsNewManifest(url)) ?? cachedManifest(url);
  const entry =
    manifest && latestWhatsNewEntry(manifest, { current: APP_VERSION, surface: WHATS_NEW_SURFACE });
  return manifest && entry
    ? { entries: [entry], truncated: false, releasesUrl: manifest.releasesUrl }
    : undefined;
}
