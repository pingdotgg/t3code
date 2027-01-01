import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import { pauseUpdateGroups } from "@t3tools/client-runtime/state/grouped-updates";
import { EMPTY_SHELL_STATE } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as SplashScreen from "expo-splash-screen";
import { AppState, Dimensions, Platform } from "react-native";

import { environmentCatalog } from "./connection/catalog";
import { readHomeShells } from "./connection/environment-cache-store";
import { prewarmDpopProofKeyPair } from "./features/cloud/dpop";
import { relaySessionRestore } from "./features/cloud/relaySessionRestore";
import {
  disposeOnFoundationReplace,
  type FoundationHotModule,
} from "./lib/foundation-fast-refresh";
import { appAtomRegistry } from "./state/atom-registry";
import { mobilePreferencesAtom } from "./state/preferences";
import { shellCachesReadAtom, startupShellsAtom } from "./state/shell";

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

/** Names the last signed-in account once the saved machines are known, before any answers. */
function startRelaySessionRestore(): () => void {
  let unsubscribe: (() => void) | null = null;
  const stop = () => {
    unsubscribe?.();
    unsubscribe = null;
  };
  const onCatalog = () => {
    const catalog = appAtomRegistry.get(environmentCatalog.catalogValueAtom);
    if (!catalog.isReady) return;
    stop();
    relaySessionRestore.restore(catalog.entries.values());
  };
  unsubscribe = appAtomRegistry.subscribe(environmentCatalog.catalogValueAtom, onCatalog);
  onCatalog();
  return stop;
}

/** Android stops JS timers in the background, where a queued message still waits to be sent. */
function pauseUpdateGroupsInBackground(): () => void {
  if (Platform.OS !== "android") return () => {};
  const onState = (state: string | null | undefined) => pauseUpdateGroups(state === "background");
  onState(AppState.currentState);
  const subscription = AppState.addEventListener("change", onState);
  return () => subscription.remove();
}

const startupDisposers = [
  pauseUpdateGroupsInBackground(),
  // Mounts the connection catalog and fans out to each enabled environment's cached shell
  // and opening-session sync before App's UI module graph evaluates.
  appAtomRegistry.mount(shellCachesReadAtom),
  appAtomRegistry.mount(mobilePreferencesAtom),
  startRelaySessionRestore(),
  startRememberedThreadPreopen(),
];

disposeOnFoundationReplace(typeof module === "undefined" ? undefined : module.hot, () => {
  for (const dispose of startupDisposers) dispose();
});

/**
 * Gives Home the rows of the last launch. Blocks the JS thread, so it runs once the connections
 * have had their turn to send their first requests, and before App's UI graph holds the thread.
 */
function showHomeShells(environmentIds: ReadonlyArray<EnvironmentId>): void {
  const shells = readHomeShells(environmentIds);
  if (shells.size === 0) return;
  appAtomRegistry.set(
    startupShellsAtom,
    new Map(
      // The state each environment's own shell starts in, once it is read.
      Array.from(shells, ([environmentId, snapshot]) => [
        environmentId,
        { ...EMPTY_SHELL_STATE, snapshot: Option.some(snapshot), status: "synchronizing" },
      ]),
    ),
  );
}

let earlyStartupReady: Promise<void> | null = null;

/**
 * Resolves once the connection catalog is hydrated and enabled environments have had a brief
 * window to start native storage and network I/O before App evaluates, or after a short cap so
 * offline or locked launches never stall.
 */
export function waitForEarlyStartup(): Promise<void> {
  earlyStartupReady ??= new Promise<void>((resolve) => {
    let unsubCatalog: (() => void) | null = null;
    let capTimer: ReturnType<typeof setTimeout> | null = null;

    const done = () => {
      if (capTimer !== null) clearTimeout(capTimer);
      capTimer = null;
      resolve();
    };

    // Outlives the cap: a catalog that loads after it still gets its rows on screen early.
    const onCatalog = () => {
      const catalog = appAtomRegistry.get(environmentCatalog.catalogValueAtom);
      if (!catalog.isReady) return;
      unsubCatalog?.();
      unsubCatalog = null;
      const environmentIds = [...enabledEnvironmentIds(catalog)];
      if (environmentIds.length === 0) {
        done();
        return;
      }
      setTimeout(() => {
        showHomeShells(environmentIds);
        done();
      }, CONNECTION_KICKOFF_YIELD_MS);
    };

    capTimer = setTimeout(done, EARLY_STARTUP_CAP_MS);
    unsubCatalog = appAtomRegistry.subscribe(environmentCatalog.catalogValueAtom, onCatalog);
    onCatalog();
  });
  return earlyStartupReady;
}
