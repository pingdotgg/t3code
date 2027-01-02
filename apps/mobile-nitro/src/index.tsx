// Must stay first: installs the globals the shared runtime expects.
import "./platform/globals.ts";
import {
  Component,
  type ComponentType,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useSyncExternalStore,
} from "react";
import { registerApp, ScrollView, ScrollViewContent, Text } from "nitro-ui-renderer";

import {
  markPerf,
  markStartupPhase,
  onFirstThreadRowsLoaded,
  onLiveThreadShellDrawn,
} from "./platform/startupTrace.ts";
import { readPreferencesFile } from "./state/preferencesFile.ts";

// Pool simulators do not stream app logs back, so startup failures render on screen.
function FailureScreen(props: { readonly error: unknown; readonly children?: ReactNode }) {
  const error = props.error;
  const text =
    error instanceof Error
      ? `${error.name}: ${error.message}\n\n${error.stack ?? ""}`
      : String(error);
  return (
    <ScrollView layout={{ flex: 1 }} style={{ background: 0xffffffff }}>
      <ScrollViewContent layout={{ padding: 20, paddingTop: 80, gap: 12 }}>
        <Text fontWeight="bold" color={0xd70015ff}>
          {/* oxlint-disable-next-line t3code/no-untranslated-copy -- renders before the app and its catalogs load */}
          T3 Nitro failed to start
        </Text>
        {props.children}
        <Text fontSize={12} color={0x1c1c1eff}>
          {text}
        </Text>
      </ScrollViewContent>
    </ScrollView>
  );
}

class Boundary extends Component<
  {
    readonly children: ReactNode;
    readonly RetryButton: ComponentType<{ readonly onPress: () => void }>;
  },
  { error: unknown }
> {
  override state = { error: undefined as unknown };
  static getDerivedStateFromError(error: unknown) {
    return { error };
  }
  override componentDidCatch(error: unknown, info: { readonly componentStack?: string | null }) {
    void import("./features/settings/crashLog.ts")
      .then(({ recordStartupCrash }) => recordStartupCrash(error, info.componentStack ?? undefined))
      .catch(() => undefined);
  }
  private readonly retry = () => this.setState({ error: undefined });
  override render() {
    const { children, RetryButton } = this.props;
    return this.state.error === undefined ? (
      children
    ) : (
      <FailureScreen error={this.state.error}>
        <RetryButton onPress={this.retry} />
      </FailureScreen>
    );
  }
}

// Started ahead of the modules below, so it is done by the time they need it.
void readPreferencesFile();

type AppLoad =
  | (Pick<typeof import("./App.tsx"), "App" | "AppRetryButton"> & { stopPrewarming: () => void })
  | { error: unknown };

// Start evaluating the app before the first React commit. Keep evaluation failures renderable.
// GT must be set up before any shared runtime code runs: client-runtime renders English error
// text with gt-i18n's mSource, which throws until initializeGT(), and a connection layer that
// throws while building leaves the catalog and T3 Connect empty. initializeGT needs the polyfills.
const appLoad = import("./platform/intlPolyfills.ts")
  .then(() => import("./i18n/messages.ts"))
  .then(({ ensureGTInitialized }) => ensureGTInitialized())
  .then(() =>
    Promise.all([
      import("@t3tools/client-runtime/connection"),
      import("./state/environments.ts"),
      import("./state/registry.ts"),
      import("./state/relaySessionRestore.ts"),
      import("./state/threadList.ts"),
      import("./state/threads.ts"),
    ]),
  )
  .then(
    async ([
      { hasRelayRoute },
      { environmentCatalog, environmentShell },
      { appAtomRegistry },
      { restoreRelaySession },
      { shownEnvironmentOperateScopesAtom, threadListEnvironmentsAtom, workspaceStateAtom },
      { environmentProjects, steadyNavigationThreadShellsAtom },
    ]): Promise<AppLoad> => {
      const prewarmStops: Array<() => void> = [];
      const prewarmedShells = new Set<string>();
      let cloudStarted = false;
      let cloudFallbackTimer: ReturnType<typeof setTimeout> | undefined;
      let stopLiveListener: (() => void) | undefined;

      const triggerCloudStart = () => {
        if (cloudStarted) return;
        cloudStarted = true;
        if (cloudFallbackTimer !== undefined) {
          clearTimeout(cloudFallbackTimer);
          cloudFallbackTimer = undefined;
        }
        stopLiveListener?.();
        stopLiveListener = undefined;
        void import("./state/cloud.ts")
          .then(({ startCloudAccount }) => startCloudAccount())
          .catch(() => undefined);
      };

      markPerf("connections-start");
      prewarmStops.push(appAtomRegistry.mount(environmentCatalog.catalogAtom));
      // What Chats reads at its first render. Mounted here, each environment's cached config
      // and connection state load while the app module evaluates, so the list is built once.
      prewarmStops.push(
        appAtomRegistry.mount(threadListEnvironmentsAtom),
        appAtomRegistry.mount(workspaceStateAtom),
        appAtomRegistry.mount(shownEnvironmentOperateScopesAtom),
        appAtomRegistry.mount(steadyNavigationThreadShellsAtom),
        appAtomRegistry.mount(environmentProjects.projectsAtom),
      );
      prewarmStops.push(
        appAtomRegistry.subscribe(
          environmentCatalog.catalogValueAtom,
          (catalog) => {
            const entries = [...catalog.entries.values()];
            // Before Clerk loads, so a saved relay token connects without waiting for it.
            restoreRelaySession(entries);
            const enabled = entries.filter((entry) => entry.enabled);
            for (const entry of enabled) {
              const id = entry.target.environmentId;
              if (!prewarmedShells.has(id)) {
                prewarmedShells.add(id);
                prewarmStops.push(appAtomRegistry.mount(environmentShell.stateAtom(id)));
              }
            }
            if (!cloudStarted && entries.length > 0) {
              const hasEnabledRelay = enabled.some(
                (entry) => entry.target._tag === "RelayConnectionTarget",
              );
              const hasEnabledRelayRoute = enabled.some((entry) => hasRelayRoute(entry));
              const hasEnabledDirect = enabled.some(
                (entry) => entry.target._tag !== "RelayConnectionTarget",
              );
              if (hasEnabledRelay || !hasEnabledDirect) {
                triggerCloudStart();
              } else if (stopLiveListener === undefined) {
                if (cloudFallbackTimer !== undefined) {
                  clearTimeout(cloudFallbackTimer);
                }
                // Direct targets with a relay fallback still need Clerk if LAN fails; waiting on
                // live-shell would stall them behind the 500 ms timer, so start right after the
                // first cached home rows draw.
                stopLiveListener = hasEnabledRelayRoute
                  ? onFirstThreadRowsLoaded(triggerCloudStart)
                  : onLiveThreadShellDrawn(triggerCloudStart);
                cloudFallbackTimer = setTimeout(
                  triggerCloudStart,
                  hasEnabledRelayRoute ? 350 : 500,
                );
              }
            }
          },
          { immediate: true },
        ),
      );

      const stopPrewarming = () => {
        if (cloudFallbackTimer !== undefined) {
          clearTimeout(cloudFallbackTimer);
          cloudFallbackTimer = undefined;
        }
        stopLiveListener?.();
        stopLiveListener = undefined;
        for (const stop of prewarmStops) stop();
        prewarmStops.length = 0;
      };

      try {
        markStartupPhase("App import started");
        if (!cloudStarted && stopLiveListener === undefined) {
          // Empty or still-loading catalog: ensure cloud account starts promptly if no direct target claims priority.
          cloudFallbackTimer = setTimeout(triggerCloudStart, 250);
        }
        // Before the first render, so Chats lays out its shelves and filters once.
        await (await import("./state/preferences.ts")).loadPreferences();
        const { App, AppRetryButton } = await import("./App.tsx");
        markStartupPhase("App module evaluated");
        return { App, AppRetryButton, stopPrewarming };
      } catch (error) {
        stopPrewarming();
        void import("./features/settings/crashLog.ts")
          .then(({ recordStartupCrash }) => recordStartupCrash(error))
          .catch(() => undefined);
        return { error };
      }
    },
  )
  .catch((error: unknown): AppLoad => {
    void import("./features/settings/crashLog.ts")
      .then(({ recordStartupCrash }) => recordStartupCrash(error))
      .catch(() => undefined);
    return { error };
  });

// The app has usually loaded before the scene asks for its root, so the first commit renders
// it. Waiting for an effect and a state update instead costs two scheduler turns at launch.
let settledAppLoad: AppLoad | null = null;
const appLoadListeners = new Set<() => void>();
void appLoad.then((result) => {
  settledAppLoad = result;
  for (const listener of appLoadListeners) listener();
});
const subscribeAppLoad = (listener: () => void) => {
  appLoadListeners.add(listener);
  return () => {
    appLoadListeners.delete(listener);
  };
};
const readAppLoad = () => settledAppLoad;

function Root() {
  const loaded = useSyncExternalStore(subscribeAppLoad, readAppLoad);
  const hasLoaded = loaded !== null;
  useLayoutEffect(() => {
    // The launch screen's color gives way to the app here; there is no splash to hide.
    if (hasLoaded) markPerf("splash-hidden");
  }, [hasLoaded]);
  useEffect(
    () => () => {
      void appLoad.then((result) => {
        if ("App" in result) result.stopPrewarming();
      });
    },
    [],
  );
  // Blank while the app module loads: the window shows the launch screen's color underneath.
  if (loaded === null) return null;
  if ("error" in loaded) return <FailureScreen error={loaded.error} />;
  return (
    <Boundary RetryButton={loaded.AppRetryButton}>
      <loaded.App />
    </Boundary>
  );
}

registerApp(Root);
