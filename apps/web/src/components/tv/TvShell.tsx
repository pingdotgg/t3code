import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { Link, useLocation, useNavigate, useParams } from "@tanstack/react-router";
import { lastServerRoundTripMs, minuteTick } from "@t3tools/client-runtime/clock";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { isPrivateNetworkHost } from "@t3tools/shared/hostClassification";
import { msg, T, useGT, useLocale, useMessages } from "gt-react";
import {
  CircleAlertIcon,
  MessageSquareTextIcon,
  SettingsIcon,
  ActivityIcon,
  MoonIcon,
} from "lucide-react";
import {
  lazy,
  Suspense,
  useEffect,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from "react";
import { cn } from "~/lib/utils";
import { tickTextContent } from "~/lib/tickTextContent";
import { useClientSettings } from "~/hooks/useSettings";
import { formatShortTimestamp } from "~/timestampFormat";
import { usePreparedConnection } from "~/state/session";
import { useEnvironments } from "~/state/environments";
import { useIssueList } from "~/state/issues";
import { usePullRequestHostList } from "~/state/pullRequests";
import {
  TvPreferencesContext,
  tvFontSize,
  useStoredTvPreferences,
  useTvPreferences,
} from "./tvPreferences";
import { TV_GLASS, TvButton } from "./TvControls";
import { TvTaskAlertLayer, useTvTaskAlerts } from "./TvTaskAlerts";
import { TvBackContext, useTvBackStack } from "./tvOverlayBack";

const TvAmbientScreensaver = lazy(() => import("./TvAmbientScreensaver"));
const IDLE_ACTIVITY = ["pointermove", "pointerdown", "touchstart", "keydown", "wheel"] as const;

declare global {
  interface Window {
    y3HarmonyTv?: { setKeepScreenOn?: (enabled: boolean) => void };
  }
}

const NAVIGATION = [
  { to: "/tv", label: msg("Threads", { $context: "tv navigation" }), icon: MessageSquareTextIcon },
  {
    to: "/tv/pull-requests",
    label: msg("PRs", { $context: "tv navigation" }),
    icon: PullRequestGlyph.pullRequest,
  },
  { to: "/tv/issues", label: msg("Issues", { $context: "tv navigation" }), icon: CircleAlertIcon },
  { to: "/tv/usage", label: msg("Usage", { $context: "tv navigation" }), icon: ActivityIcon },
  { to: "/tv/settings", label: msg("Settings", { $context: "tv navigation" }), icon: SettingsIcon },
] as const;

export function TvShell({ children, paired = true }: { children: ReactNode; paired?: boolean }) {
  const preferences = useStoredTvPreferences();
  const {
    tvScale,
    overscanSafeArea,
    nightDimming,
    keepScreenOn,
    completionSoundEnabled,
    screensaverIdleMinutes,
    screensaverIntervalSeconds,
  } = preferences[0];
  const [standby, setStandby] = useState(false);
  const back = useTvBackStack();
  const navigate = useNavigate();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- standby owns Back even while the screensaver bundle loads
  useLayoutEffect(() => {
    if (paired && standby) return back.registerTvBackHandler(() => setStandby(false));
  }, [back, paired, standby]);
  const { alerts, dismiss } = useTvTaskAlerts(paired, completionSoundEnabled);
  function openAlertThread(thread: ScopedThreadRef) {
    setStandby(false);
    void navigate({ to: "/tv/$environmentId/$threadId", params: thread });
  }
  const notifications =
    paired && alerts.length > 0 ? (
      <TvTaskAlertLayer alerts={alerts} dismiss={dismiss} onOpen={openAlertThread} />
    ) : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keep body portals dark even when the app theme reapplies on system changes
  useLayoutEffect(() => {
    const root = document.documentElement;
    const wasDark = root.classList.contains("dark");
    const surface = root.dataset.tvSurface;
    const scheme = root.style.getPropertyValue("color-scheme");
    const schemePriority = root.style.getPropertyPriority("color-scheme");
    root.classList.add("dark");
    root.dataset.tvSurface = "true";
    root.style.colorScheme = "dark";
    const themeObserver = new MutationObserver(() => {
      if (!root.classList.contains("dark")) root.classList.add("dark");
    });
    themeObserver.observe(root, { attributeFilter: ["class"] });
    return () => {
      themeObserver.disconnect();
      root.classList.toggle("dark", wasDark);
      if (surface === undefined) delete root.dataset.tvSurface;
      else root.dataset.tvSurface = surface;
      root.style.setProperty("color-scheme", scheme, schemePriority);
    };
  }, []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- apply the persisted preference to the native and browser screen locks
  useEffect(() => {
    try {
      window.y3HarmonyTv?.setKeepScreenOn?.(keepScreenOn);
    } catch {
      // An older ArkWeb shell or a restricted page may not expose the proxy.
    }
    const wakeLock = navigator.wakeLock;
    if (!keepScreenOn || !wakeLock) return;
    let active = true;
    let requesting = false;
    let lock: WakeLockSentinel | undefined;
    function release() {
      const previous = lock;
      lock = undefined;
      if (previous && !previous.released) void previous.release().catch(() => {});
    }
    async function sync() {
      if (document.hidden) {
        release();
        return;
      }
      if (requesting || (lock && !lock.released)) return;
      requesting = true;
      try {
        const next = await wakeLock.request("screen");
        if (!active || document.hidden) await next.release();
        else lock = next;
      } catch {
        // Insecure LAN origins and some platforms deny Wake Lock; ArkWeb uses the native bridge.
      }
      requesting = false;
    }
    document.addEventListener("visibilitychange", sync);
    void sync();
    return () => {
      active = false;
      document.removeEventListener("visibilitychange", sync);
      release();
    };
  }, [keepScreenOn]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- track browser input and visibility to start standby after inactivity
  useEffect(() => {
    if (!paired || standby || screensaverIdleMinutes === 0) return;
    const interval = screensaverIdleMinutes * 60_000;
    let lastActivity = 0;
    let hidden = document.hidden;
    let timer: number | undefined;
    let pointer: { x: number; y: number } | undefined;
    function markActivity(event: Event) {
      if (!event.isTrusted || document.hidden) return;
      if (event.type === "pointermove" && event instanceof MouseEvent) {
        const { clientX: x, clientY: y } = event;
        if (pointer?.x === x && pointer.y === y) return;
        pointer = { x, y };
      }
      lastActivity = performance.now();
    }
    function checkIdle() {
      if (document.hidden) return;
      const remaining = interval - (performance.now() - lastActivity);
      if (remaining <= 0) setStandby(true);
      else timer = window.setTimeout(checkIdle, remaining);
    }
    function reset() {
      window.clearTimeout(timer);
      lastActivity = performance.now();
      checkIdle();
    }
    function onVisibilityChange() {
      if (hidden === document.hidden) return;
      hidden = document.hidden;
      reset();
    }
    reset();
    const options = { capture: true, passive: true };
    for (const event of IDLE_ACTIVITY) window.addEventListener(event, markActivity, options);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.clearTimeout(timer);
      for (const event of IDLE_ACTIVITY) window.removeEventListener(event, markActivity, options);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [paired, screensaverIdleMinutes, standby]);
  return (
    <TvPreferencesContext value={preferences}>
      <main
        data-tv-root
        className={cn(
          "tv-shell dark h-dvh w-full overflow-hidden",
          overscanSafeArea ? "p-tv-overscan" : "p-tv-frame",
        )}
        style={
          {
            "--tv-font": tvFontSize(tvScale),
            "--tv-dimming": nightDimming / 100,
          } as CSSProperties
        }
      >
        <TvBackContext value={back}>
          <div className="tv-chassis relative flex h-full w-full gap-3 overflow-hidden rounded-tv-chassis border border-tv-frame-edge p-2 text-tv-base 2xl:p-3">
            {paired ? <TvNavigation onStandby={() => setStandby(true)} /> : null}
            {children}
            {paired && standby ? (
              <Suspense fallback={notifications}>
                <TvAmbientScreensaver
                  intervalSeconds={screensaverIntervalSeconds}
                  overscanSafeArea={overscanSafeArea}
                  onWake={() => setStandby(false)}
                  notifications={notifications}
                />
              </Suspense>
            ) : (
              notifications
            )}
            {nightDimming > 0 ? (
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 z-20 bg-black opacity-(--tv-dimming)"
              />
            ) : null}
          </div>
        </TvBackContext>
      </main>
    </TvPreferencesContext>
  );
}

function TvNavigation({ onStandby }: { onStandby: () => void }) {
  const gt = useGT();
  const messages = useMessages();
  const pathname = useLocation({ select: (location) => location.pathname });
  const { environmentId } = useParams({ strict: false });
  const workbenchEnvironment = useLocation({
    select: (location) =>
      location.pathname === "/tv/files" ? location.search.tvEnvironmentId : undefined,
  });
  const { environments } = useEnvironments();
  const [{ preferredHost }] = useTvPreferences();
  const activeEnvironment =
    environments.find((entry) => entry.environmentId === (environmentId ?? workbenchEnvironment)) ??
    environments.find((entry) => entry.environmentId === preferredHost && entry.entry.enabled) ??
    environments.find((entry) => entry.connection.phase === "connected");
  const pullRequests = usePullRequestHostList(
    environments.flatMap((environment) =>
      environment.entry.enabled &&
      environment.serverConfig?.environment.capabilities.pullRequests === true
        ? [
            {
              environmentId: environment.environmentId,
              input: { state: "open" as const, limit: 20 },
            },
          ]
        : [],
    ),
  ).data;
  const issues = useIssueList(
    environments.flatMap((environment) =>
      environment.entry.enabled &&
      environment.serverConfig?.environment.capabilities.issues === true
        ? [
            {
              environmentId: environment.environmentId,
              input: { state: "open" as const, limit: 20 },
            },
          ]
        : [],
    ),
  ).answers;
  const issueCount = new Set(
    issues.flatMap(([, result]) => result.entries.map((issue) => issue.url)),
  ).size;
  const prCount = pullRequests?.entries.length ?? 0;
  return (
    <aside className={`${TV_GLASS} flex w-[88px] shrink-0 flex-col items-center gap-4 px-1.5 py-3`}>
      <Link
        to="/tv"
        className="grid min-h-12 min-w-12 place-items-center rounded-2xl border border-(--silk-glass-border) bg-(image:--silk-emblem-bg) text-2xl font-bold shadow-(--silk-emblem-shadow)"
      >
        Y3
      </Link>
      <span className="rounded-full border border-(--silk-soft-edge) px-2 font-mono text-sm text-(--silk-violet)">
        /tv
      </span>
      <nav
        aria-label={gt("TV navigation")}
        className="flex w-full flex-1 flex-col items-center gap-2 overflow-y-auto scrollbar-gutter-both px-0.5 py-1"
      >
        {NAVIGATION.map(({ to, label, icon: Icon }) => {
          const active =
            pathname === to || (to === "/tv" && !NAVIGATION.some((item) => item.to === pathname));
          const count = to === "/tv/pull-requests" ? prCount : to === "/tv/issues" ? issueCount : 0;
          const more =
            to === "/tv/pull-requests"
              ? pullRequests?.truncated || Object.keys(pullRequests?.nextCursors ?? {}).length > 0
              : to === "/tv/issues" &&
                issues.some(([, result]) => Object.keys(result.nextCursors).length > 0);
          return (
            <Link
              key={to}
              to={to}
              inactiveProps={{ "aria-current": active ? "page" : false }}
              activeOptions={{ exact: true, includeSearch: false }}
              className="tv-rail-item relative flex size-[66px] shrink-0 touch-manipulation flex-col items-center justify-center gap-1 border text-center text-tv-small font-semibold text-tv-ink"
            >
              <Icon className="size-6" aria-hidden="true" />
              {messages(label)}
              {count > 0 ? (
                <span className="tv-rail-count absolute -top-0.5 -end-0.5 min-w-5 rounded-full px-1 text-xs tabular-nums">
                  {count}
                  {more ? "+" : null}
                </span>
              ) : null}
            </Link>
          );
        })}
      </nav>
      <TvButton compact className="w-full flex-col px-1 py-2" onClick={onStandby}>
        <MoonIcon className="size-5" aria-hidden="true" />
        <T>Standby</T>
      </TvButton>
      <TvConnection
        environmentId={activeEnvironment?.environmentId ?? null}
        connected={activeEnvironment?.connection.phase === "connected"}
        label={activeEnvironment?.label}
      />
      <TvClock />
    </aside>
  );
}

function TvConnection({
  environmentId,
  connected,
  label,
}: {
  environmentId: EnvironmentId | null;
  connected: boolean;
  label?: string | undefined;
}) {
  const gt = useGT();
  const prepared = usePreparedConnection(environmentId);
  const target = prepared._tag === "Some" ? prepared.value : null;
  const host = target ? new URL(target.httpBaseUrl).hostname : null;
  return (
    <div
      aria-label={label}
      className={cn(
        "flex flex-col items-center gap-1 text-xs",
        connected ? "text-(--silk-green)" : "text-(--silk-amber)",
      )}
    >
      <span className="flex items-center gap-1.5">
        <span
          aria-hidden="true"
          className="size-2 rounded-full bg-current shadow-(--silk-provider-ready-glow)"
        />
        {!connected ? (
          <T>Offline</T>
        ) : target?.target._tag === "RelayConnectionTarget" ? (
          <T>Relay</T>
        ) : host && isPrivateNetworkHost(host) ? (
          "LAN"
        ) : (
          <T>Live</T>
        )}
      </span>
      {connected && environmentId !== null ? (
        <span
          aria-label={gt("Last host round-trip time")}
          className="font-mono"
          ref={tickTextContent(() => {
            const latency = lastServerRoundTripMs(environmentId);
            return latency === null ? "" : gt("{ms} ms", { ms: Math.round(latency) });
          }, true)}
        />
      ) : null}
    </div>
  );
}

function TvClock() {
  const locale = useLocale();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const minute = useSyncExternalStore(
    minuteTick.subscribe,
    minuteTick.getSnapshot,
    minuteTick.getSnapshot,
  );
  return (
    <time className="font-mono text-sm tabular-nums" dateTime={`${minute}Z`}>
      {formatShortTimestamp(`${minute}Z`, timestampFormat, locale)}
    </time>
  );
}
