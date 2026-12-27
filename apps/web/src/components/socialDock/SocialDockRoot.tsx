import { useAtomValue } from "@effect/atom-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toastManager } from "~/components/ui/toast";
import { getClientSettings, useClientSettings } from "~/hooks/useSettings";
import { runningThreadKeepAliveAtom } from "~/state/threads";
import { hasNotificationSound, playNotificationSound } from "~/threadNotifications";
import { SOCIAL_DOCK_APPS, type SocialDockAppId } from "./socialDockApps";
import { SocialDockPanel } from "./SocialDockPanel";

function countRunningThreads(kept: ReadonlyMap<string, ReadonlySet<string>>): number {
  let count = 0;
  for (const threadIds of kept.values()) {
    count += threadIds.size;
  }
  return count;
}

export function SocialDockRoot() {
  const settings = useClientSettings();
  const keptThreads = useAtomValue(runningThreadKeepAliveAtom);
  const runningCount = useMemo(() => countRunningThreads(keptThreads), [keptThreads]);

  const [isDockVisible, setIsDockVisible] = useState(false);
  const [activeAppId, setActiveAppId] = useState<SocialDockAppId | null>(null);
  const [pauseTrigger, setPauseTrigger] = useState(0);

  const prevRunningCountRef = useRef(runningCount);
  const hideTimerRef = useRef<number | null>(null);

  const cancelScheduledHide = useCallback(() => {
    if (hideTimerRef.current !== null) {
      window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
  }, []);

  const handleDockMouseEnter = useCallback(() => {
    cancelScheduledHide();
    setIsDockVisible(true);
  }, [cancelScheduledHide]);

  const handleDockMouseLeave = useCallback(() => {
    cancelScheduledHide();
    if (activeAppId !== null) return;
    hideTimerRef.current = window.setTimeout(() => {
      hideTimerRef.current = null;
      setIsDockVisible(false);
    }, 220);
  }, [activeAppId, cancelScheduledHide]);

  useEffect(() => cancelScheduledHide, [cancelScheduledHide]);

  const sideDockEnabled = settings.sideDockEnabled;

  const enabledApps = useMemo(
    () => SOCIAL_DOCK_APPS.filter((app) => settings[app.settingKey]),
    [settings],
  );

  const activeApp = useMemo(
    () => (activeAppId ? (enabledApps.find((app) => app.id === activeAppId) ?? null) : null),
    [activeAppId, enabledApps],
  );

  // Close panel if the active app gets disabled.
  useEffect(() => {
    if (activeAppId && !activeApp) {
      setActiveAppId(null);
    }
  }, [activeAppId, activeApp]);

  // Agent lifecycle integration: slide out when work starts; pause & notify when work finishes.
  useEffect(() => {
    const prev = prevRunningCountRef.current;
    prevRunningCountRef.current = runningCount;

    if (!sideDockEnabled || enabledApps.length === 0) {
      return;
    }

    if (prev === 0 && runningCount > 0) {
      setIsDockVisible(true);
    } else if (prev > 0 && runningCount === 0) {
      if (activeAppId !== null) {
        setPauseTrigger((n) => n + 1);
      }
      if (settings.inAppNotificationsEnabled) {
        toastManager.add({
          type: "success",
          title: "Work complete",
          description: "Your agent finished working.",
        });
      }
      if (
        !settings.notificationsOnlyWhenNeeded &&
        hasNotificationSound(settings.notificationMode)
      ) {
        void playNotificationSound("completion", () => {
          const current = getClientSettings();
          return (
            !current.notificationsOnlyWhenNeeded && hasNotificationSound(current.notificationMode)
          );
        });
      }
    }
  }, [
    runningCount,
    sideDockEnabled,
    enabledApps.length,
    activeAppId,
    settings.inAppNotificationsEnabled,
    settings.notificationsOnlyWhenNeeded,
    settings.notificationMode,
  ]);

  // Tuck dock back in when user clicks or focuses the chat composer (while panel is closed).
  useEffect(() => {
    const handleInteract = (event: Event) => {
      if (activeAppId !== null) return;
      const target = event.target;
      if (target instanceof Element && target.closest('[data-slot="composer-shell"]')) {
        setIsDockVisible(false);
      }
    };

    document.addEventListener("pointerdown", handleInteract, true);
    document.addEventListener("focusin", handleInteract, true);
    return () => {
      document.removeEventListener("pointerdown", handleInteract, true);
      document.removeEventListener("focusin", handleInteract, true);
    };
  }, [activeAppId]);

  const handleClosePanel = useCallback(() => {
    setActiveAppId(null);
    setIsDockVisible(false);
  }, []);

  if (!sideDockEnabled || enabledApps.length === 0) {
    return null;
  }

  const dockShown = isDockVisible || activeApp !== null;

  return (
    <>
      {/* Right-edge hover zone with subtle thin white indicator bar */}
      <div
        aria-hidden="true"
        className="group fixed top-1/2 right-0 z-[44] flex h-44 w-4 -translate-y-1/2 items-center justify-end pr-1"
        onMouseEnter={handleDockMouseEnter}
        onMouseLeave={handleDockMouseLeave}
      >
        <div
          className={`h-14 w-[3px] rounded-full bg-white/45 shadow-sm transition-all duration-300 ease-[var(--ease-drawer)] group-hover:h-16 group-hover:bg-white/80 ${
            dockShown ? "pointer-events-none opacity-0" : "opacity-100"
          }`}
        />
      </div>

      {/* Floating compact macOS-style mini-dock */}
      <nav
        aria-label="Social side dock"
        onMouseEnter={handleDockMouseEnter}
        onMouseLeave={handleDockMouseLeave}
        className={`glass-backdrop fixed top-1/2 right-2.5 z-[44] flex -translate-y-1/2 flex-col items-center gap-1 rounded-2xl border border-border/70 bg-card/90 p-1.5 shadow-xl ring-1 ring-black/5 transition-transform duration-300 ease-[var(--ease-drawer)] dark:ring-white/5 ${
          dockShown ? "translate-x-0" : "translate-x-[calc(100%+16px)]"
        }`}
      >
        {enabledApps.map((app) => {
          const Icon = app.Icon;
          const isActive = activeApp?.id === app.id;
          return (
            <button
              key={app.id}
              type="button"
              title={app.label}
              aria-label={app.label}
              aria-pressed={isActive}
              onClick={() => setActiveAppId((current) => (current === app.id ? null : app.id))}
              className={`flex h-9 w-9 items-center justify-center rounded-xl transition-transform duration-150 hover:scale-110 ${
                isActive
                  ? "bg-accent text-foreground ring-1 ring-border"
                  : "text-muted-foreground hover:bg-accent/70 hover:text-foreground"
              }`}
            >
              <Icon className="h-4 w-4" />
            </button>
          );
        })}
      </nav>

      {/* Slide-out embedded panel (unmounted when closed to free RAM) */}
      {activeApp ? (
        <SocialDockPanel app={activeApp} pauseTrigger={pauseTrigger} onClose={handleClosePanel} />
      ) : null}
    </>
  );
}
