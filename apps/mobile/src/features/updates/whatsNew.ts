import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import {
  decideMobileWhatsNewLaunch,
  latestWhatsNewEntry,
  parseWhatsNewManifest,
  type WhatsNewEntry,
  type WhatsNewManifest,
} from "@t3tools/shared/whatsNew";
import * as Option from "effect/Option";
import Constants from "expo-constants";
import { useSyncExternalStore } from "react";

import { isAppActive, subscribeAppActive } from "../../lib/appState";
import { rootNavigationRef } from "../../lib/rootNavigation";
import { loadPreferences, updatePreferences } from "../../persistence/imperative";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentThreadShells } from "../../state/threads";

/** Set only by the official EAS workflows, so forks and source builds never fetch it. */
export const WHATS_NEW_URL = process.env.EXPO_PUBLIC_WHATS_NEW_URL?.trim() || null;

export interface WhatsNewRequest {
  readonly entries: ReadonlyArray<WhatsNewEntry>;
  readonly truncated: boolean;
  readonly releasesUrl: string;
}

let request: WhatsNewRequest | null = null;
let pending: { readonly request: WhatsNewRequest; readonly lastSeenEntry: string } | null = null;
let cachedManifest: WhatsNewManifest | undefined;
const listeners = new Set<() => void>();

function setRequest(next: WhatsNewRequest | null): void {
  request = next;
  for (const listener of listeners) listener();
}

export function useWhatsNewRequest(): WhatsNewRequest | null {
  return useSyncExternalStore(
    (onChange) => {
      listeners.add(onChange);
      return () => listeners.delete(onChange);
    },
    () => request,
  );
}

async function fetchManifest(url: string): Promise<WhatsNewManifest | undefined> {
  try {
    const response = await fetch(url);
    if (!response.ok) return cachedManifest;
    const manifest = Option.getOrUndefined(parseWhatsNewManifest(await response.text(), url));
    if (manifest) cachedManifest = manifest;
    return manifest;
  } catch {
    return cachedManifest;
  }
}

/** Not over another sheet or modal, and not over a thread that is mid-turn. */
function canPresent(): boolean {
  if (!isAppActive() || !rootNavigationRef.isReady()) return false;
  const state = rootNavigationRef.getRootState();
  const route = state?.routes[state.index];
  if (route?.name === "Home") return true;
  if (route?.name !== "Thread") return false;
  const params = route.params as
    | { readonly environmentId?: EnvironmentId; readonly threadId?: ThreadId }
    | undefined;
  if (!params?.environmentId || !params.threadId) return true;
  const shell = appAtomRegistry.get(
    environmentThreadShells.threadShellAtom(scopeThreadRef(params.environmentId, params.threadId)),
  );
  return !threadRuntimeIsActive(shell?.runtime);
}

/** Wired to navigation state changes and app foregrounding. */
export function presentPendingWhatsNew(): void {
  if (pending === null || !canPresent()) return;
  const { request: next, lastSeenEntry } = pending;
  pending = null;
  const currentAppVersion = Constants.expoConfig?.version ?? "0.0.0";
  void updatePreferences((current) => ({
    whatsNew: { ...current.whatsNew, lastSeenAppVersion: currentAppVersion, lastSeenEntry },
  }));
  setRequest(next);
  rootNavigationRef.navigate("WhatsNew");
}

async function checkWhatsNew(url: string): Promise<void> {
  const stored = await loadPreferences();
  const preferences = stored.whatsNew ?? {};
  const currentAppVersion = Constants.expoConfig?.version ?? "0.0.0";
  if (preferences.lastSeenAppVersion === currentAppVersion) return;
  if (preferences.lastSeenAppVersion !== undefined && stored.whatsNewAfterUpdates === false) return;
  const manifest = await fetchManifest(url);
  const decision = decideMobileWhatsNewLaunch({
    lastSeenAppVersion: preferences.lastSeenAppVersion,
    lastSeenEntry: preferences.lastSeenEntry,
    currentAppVersion,
    manifest,
  });
  if (decision.kind === "record-silently") {
    await updatePreferences((current) => ({
      whatsNew: {
        ...current.whatsNew,
        lastSeenAppVersion: currentAppVersion,
        ...(decision.lastSeenEntry === null ? {} : { lastSeenEntry: decision.lastSeenEntry }),
      },
    }));
    return;
  }
  if (decision.kind !== "show" || !manifest) return;
  pending = {
    request: { ...decision.selection, releasesUrl: manifest.releasesUrl },
    lastSeenEntry: decision.lastSeenEntry,
  };
  presentPendingWhatsNew();
}

/** App-lifetime: checks once per launch and presents when the app is free. */
export function installWhatsNew(): () => void {
  if (WHATS_NEW_URL === null) return () => {};
  void checkWhatsNew(WHATS_NEW_URL).catch(() => {});
  return subscribeAppActive(presentPendingWhatsNew);
}

/** The newest entry, for Settings. Resolves false when nothing could be loaded. */
export async function openLatestWhatsNew(): Promise<boolean> {
  if (WHATS_NEW_URL === null) return false;
  const manifest = await fetchManifest(WHATS_NEW_URL);
  const entry = manifest && latestWhatsNewEntry(manifest, { surface: "mobile" });
  if (!manifest || !entry) return false;
  setRequest({ entries: [entry], truncated: false, releasesUrl: manifest.releasesUrl });
  rootNavigationRef.navigate("WhatsNew");
  return true;
}
