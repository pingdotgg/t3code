import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import {
  decideMobileWhatsNewLaunch,
  decideWhatsNewOpen,
  latestWhatsNewEntry,
  parseWhatsNewManifest,
  withoutShownWhatsNewEntries,
  type WhatsNewEntry,
  type WhatsNewManifest,
  type WhatsNewThreadState,
} from "@t3tools/shared/whatsNew";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import Constants from "expo-constants";
import { useSyncExternalStore } from "react";

import { isAppActive, subscribeAppActive } from "../../lib/appState";
import { rootNavigationRef } from "../../lib/rootNavigation";
import { loadPreferences, updatePreferences } from "../../persistence/imperative";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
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

let blockers = 0;
let watchedThread: { readonly key: string; readonly stop: () => void } | null = null;

/** For sheets outside root navigation: the announcement waits until the returned release runs. */
export function holdWhatsNew(): () => void {
  blockers += 1;
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    blockers -= 1;
    presentPendingWhatsNew();
  };
}

/** Re-decides when the thread on screen loads or finishes its turn, while a request waits. */
function watchThread(ref: ReturnType<typeof scopeThreadRef> | null): void {
  const key = ref === null ? null : `${ref.environmentId}:${ref.threadId}`;
  if (watchedThread?.key === key) return;
  watchedThread?.stop();
  watchedThread = null;
  if (ref === null || key === null) return;
  const stop = appAtomRegistry.subscribe(
    environmentThreadShells.threadShellAtom(ref),
    presentPendingWhatsNew,
  );
  watchedThread = { key, stop };
}

/** Over Home or a Thread only; anything else on the root stack counts as a popup. */
function threadOnScreen(): { readonly popupOpen: boolean; readonly thread: WhatsNewThreadState } {
  if (!rootNavigationRef.isReady()) return { popupOpen: true, thread: "none" };
  const state = rootNavigationRef.getRootState();
  const route = state?.routes[state.index];
  const popupOpen = blockers > 0 || (route?.name !== "Home" && route?.name !== "Thread");
  const params = route?.params as
    | { readonly environmentId?: EnvironmentId; readonly threadId?: ThreadId }
    | undefined;
  if (route?.name !== "Thread" || !params?.environmentId || !params.threadId) {
    watchThread(null);
    return { popupOpen, thread: "none" };
  }
  const ref = scopeThreadRef(params.environmentId, params.threadId);
  watchThread(ref);
  const shell = appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref));
  const thread = !shell ? "loading" : threadRuntimeIsActive(shell.runtime) ? "busy" : "idle";
  return { popupOpen, thread };
}

function showAfterUpdates(): boolean {
  const preferences = appAtomRegistry.get(mobilePreferencesAtom);
  return !AsyncResult.isSuccess(preferences) || preferences.value.whatsNewAfterUpdates !== false;
}

function consumePending(): void {
  if (pending === null) return;
  const { lastSeenEntry } = pending;
  pending = null;
  watchThread(null);
  const currentAppVersion = Constants.expoConfig?.version ?? "0.0.0";
  void updatePreferences((current) => ({
    whatsNew: { ...current.whatsNew, lastSeenAppVersion: currentAppVersion, lastSeenEntry },
  }));
}

/** Wired to navigation, app foregrounding, preferences, and the thread on screen. */
export function presentPendingWhatsNew(): void {
  if (pending === null) return;
  const decision = decideWhatsNewOpen({
    enabled: showAfterUpdates(),
    lastSeen: null,
    current: Constants.expoConfig?.version ?? "0.0.0",
    appFocused: isAppActive(),
    ...threadOnScreen(),
  });
  if (decision === "wait") return;
  if (decision === "drop") {
    pending = null;
    watchThread(null);
    return;
  }
  const next = pending.request;
  consumePending();
  setRequest(next);
  rootNavigationRef.navigate("WhatsNew");
}

async function checkWhatsNew(url: string): Promise<void> {
  const stored = await loadPreferences();
  const preferences = stored.whatsNew ?? {};
  const currentAppVersion = Constants.expoConfig?.version ?? "0.0.0";
  if (preferences.lastSeenAppVersion === currentAppVersion) return;
  if (preferences.lastSeenAppVersion !== undefined && stored.whatsNewAfterUpdates === false) return;
  // Builds before this feature saved other preferences; a fresh install has saved none yet.
  const existingInstall = Object.keys(stored).some(
    (key) => key !== "whatsNew" && key !== "whatsNewAfterUpdates",
  );
  const manifest = await fetchManifest(url);
  const decision = decideMobileWhatsNewLaunch({
    lastSeenAppVersion: preferences.lastSeenAppVersion,
    lastSeenEntry: preferences.lastSeenEntry,
    existingInstall,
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
  const stopAppActive = subscribeAppActive(presentPendingWhatsNew);
  const stopPreferences = appAtomRegistry.subscribe(mobilePreferencesAtom, presentPendingWhatsNew);
  return () => {
    stopAppActive();
    stopPreferences();
    watchThread(null);
  };
}

/** The newest entry, for Settings. Resolves false when nothing could be loaded. */
export async function openLatestWhatsNew(): Promise<boolean> {
  if (WHATS_NEW_URL === null) return false;
  const manifest = await fetchManifest(WHATS_NEW_URL);
  const entry = manifest && latestWhatsNewEntry(manifest, { surface: "mobile" });
  if (!manifest || !entry) return false;
  if (pending !== null) {
    // Seen by hand: what is left of the automatic request still shows later.
    const rest = withoutShownWhatsNewEntries(pending.request, [entry]);
    if (rest === null) consumePending();
    else pending = { ...pending, request: { ...pending.request, ...rest } };
  }
  setRequest({ entries: [entry], truncated: false, releasesUrl: manifest.releasesUrl });
  rootNavigationRef.navigate("WhatsNew");
  return true;
}
