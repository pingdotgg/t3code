import { setCompactWireEnabled, waitForSavedCompactWire } from "@t3tools/client-runtime/rpc";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import * as SplashScreen from "expo-splash-screen";
import { Dimensions, Platform } from "react-native";

import { environmentCatalog } from "./connection/catalog";
import { prewarmDpopProofKeyPair } from "./features/cloud/dpop";
import {
  disposeOnFoundationReplace,
  type FoundationHotModule,
} from "./lib/foundation-fast-refresh";
import type { Preferences } from "./persistence/mobile-preferences";
import { appAtomRegistry } from "./state/atom-registry";
import { mobilePreferencesAtom } from "./state/preferences";
import { shellCachesReadAtom } from "./state/shell";

declare const module: { readonly hot?: FoundationHotModule } | undefined;

// Bound how long App evaluation waits for the saved catalog and initial native I/O kickoff so a
// locked keychain or slow storage never delays rendering the shell.
const EARLY_STARTUP_CAP_MS = 25;
// Brief yield after catalog hydration so supervisor fibers read credentials and dispatch their
// first native HTTP request before App's module graph occupies the JS thread.
const CONNECTION_KICKOFF_YIELD_MS = 4;

void SplashScreen.preventAutoHideAsync().catch(() => {});
// The iOS splash shows the welcome art; Home fades in under it rather than cutting. Welcome
// covers the splash with an identical first frame, so the fade is invisible there.
if (Platform.OS === "ios") SplashScreen.setOptions({ fade: true, duration: 250 });
prewarmDpopProofKeyPair();

/**
 * On wide iOS layouts (iPad / unfolded columns), starts reading the remembered thread's cached
 * snapshot and registers its opening-session subscription as soon as preferences and the saved
 * catalog resolve, instead of waiting for navigation to mount and run `launchWorkspaceURL`.
 */
function startRememberedThreadPreopen(): () => void {
  if (Platform.OS !== "ios") return () => {};
  if (!Platform.isPad && Dimensions.get("window").width < 600) return () => {};

  let done = false;
  let unsubPrefs: (() => void) | null = null;
  let unsubCatalog: (() => void) | null = null;

  const stop = () => {
    if (done) return;
    done = true;
    unsubPrefs?.();
    unsubCatalog?.();
    unsubPrefs = null;
    unsubCatalog = null;
  };

  const tryOpen = () => {
    if (done) return;
    const prefsResult = appAtomRegistry.get(mobilePreferencesAtom);
    if (AsyncResult.isInitial(prefsResult)) return;
    if (!AsyncResult.isSuccess(prefsResult)) {
      stop();
      return;
    }
    const thread = prefsResult.value.workspaceSelections?.threads;
    if (!thread) {
      stop();
      return;
    }
    const catalog = appAtomRegistry.get(environmentCatalog.catalogValueAtom);
    if (!catalog.isReady) return;
    stop();
    const environmentId = thread.environmentId as EnvironmentId;
    if (catalog.entries.get(environmentId)?.enabled !== true) return;
    const { startOpeningEnvironmentThread } =
      require("./state/threads") as typeof import("./state/threads");
    startOpeningEnvironmentThread(environmentId, thread.threadId as ThreadId);
  };

  unsubPrefs = appAtomRegistry.subscribe(mobilePreferencesAtom, tryOpen);
  unsubCatalog = appAtomRegistry.subscribe(environmentCatalog.catalogValueAtom, tryOpen);
  tryOpen();
  return stop;
}

/** Sessions wait for the saved switch before their first socket; a later change applies to the next. */
function startCompactSync(): () => void {
  const apply = (preferences: Preferences) =>
    setCompactWireEnabled(preferences.compactSyncEnabled === true);
  waitForSavedCompactWire(
    Effect.runPromise(AtomRegistry.getResult(appAtomRegistry, mobilePreferencesAtom)).then(apply),
  );
  return appAtomRegistry.subscribe(mobilePreferencesAtom, (preferences) => {
    if (AsyncResult.isSuccess(preferences)) apply(preferences.value);
  });
}

const startupDisposers = [
  startCompactSync(),
  // Mounts the connection catalog and fans out to each enabled environment's cached shell
  // and opening-session sync before App's UI module graph evaluates.
  appAtomRegistry.mount(shellCachesReadAtom),
  appAtomRegistry.mount(mobilePreferencesAtom),
  startRememberedThreadPreopen(),
];

disposeOnFoundationReplace(typeof module === "undefined" ? undefined : module.hot, () => {
  for (const dispose of startupDisposers) dispose();
});

let earlyStartupReady: Promise<void> | null = null;

/**
 * Resolves once the connection catalog is hydrated and enabled environments have had a brief
 * window to start native storage and network I/O before App evaluates, or after a short cap so
 * offline or locked launches never stall.
 */
export function waitForEarlyStartup(): Promise<void> {
  earlyStartupReady ??= new Promise<void>((resolve) => {
    let settled = false;
    let unsubCatalog: (() => void) | null = null;
    let capTimer: ReturnType<typeof setTimeout> | null = null;
    let yieldTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      unsubCatalog?.();
      unsubCatalog = null;
      if (capTimer !== null) {
        clearTimeout(capTimer);
        capTimer = null;
      }
      if (yieldTimer !== null) {
        clearTimeout(yieldTimer);
        yieldTimer = null;
      }
    };

    const done = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };

    const onCatalog = () => {
      if (settled) return;
      const catalog = appAtomRegistry.get(environmentCatalog.catalogValueAtom);
      if (!catalog.isReady) return;
      unsubCatalog?.();
      unsubCatalog = null;
      let hasEnabled = false;
      for (const entry of catalog.entries.values()) {
        if (entry.enabled) {
          hasEnabled = true;
          break;
        }
      }
      if (!hasEnabled) {
        done();
        return;
      }
      yieldTimer = setTimeout(done, CONNECTION_KICKOFF_YIELD_MS);
    };

    capTimer = setTimeout(done, EARLY_STARTUP_CAP_MS);
    unsubCatalog = appAtomRegistry.subscribe(environmentCatalog.catalogValueAtom, onCatalog);
    onCatalog();
  });
  return earlyStartupReady;
}
