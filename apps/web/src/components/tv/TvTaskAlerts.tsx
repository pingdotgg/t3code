import { RegistryContext } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { CheckIcon, FolderIcon, ShieldQuestionIcon, XIcon } from "lucide-react";
import { useContext, useEffect, useState } from "react";
import { useStableCallback } from "~/hooks/useStableCallback";
import { cn } from "~/lib/utils";
import { useProjects } from "~/state/entities";
import { liveShellEnvironmentIdsAtom } from "~/state/shell";
import { environmentThreadShells } from "~/state/threads";
import { playNotificationSound, unlockNotificationAudio } from "~/threadNotifications";
import { ProjectFavicon } from "../ProjectFavicon";
import { TvButton } from "./TvControls";
import { nextTvTaskAlerts, type TvTaskAlert, type TvTaskAlertMemory } from "./tvTaskAlerts.logic";

const ALERT_DURATION_MS = 8_000;
type TimedAlert = TvTaskAlert & { readonly expiresAt: number };

export function useTvTaskAlerts(paired: boolean, soundEnabled: boolean) {
  const registry = useContext(RegistryContext);
  const [alerts, setAlerts] = useState<readonly TimedAlert[]>([]);
  const [wasPaired, setWasPaired] = useState(paired);
  if (wasPaired !== paired) {
    setWasPaired(paired);
    setAlerts([]);
  }
  const shouldPlay = useStableCallback(() => paired && soundEnabled);
  const dismiss = useStableCallback((alert: TimedAlert) => {
    setAlerts((current) => current.filter((item) => item !== alert));
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mobile and TV browsers require a gesture to unlock the shared Web Audio context
  useEffect(() => {
    if (!paired || !soundEnabled) return;
    window.addEventListener("pointerdown", unlockNotificationAudio, true);
    window.addEventListener("keydown", unlockNotificationAudio, true);
    return () => {
      window.removeEventListener("pointerdown", unlockNotificationAudio, true);
      window.removeEventListener("keydown", unlockNotificationAudio, true);
    };
  }, [paired, soundEnabled]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the live host snapshot is an external feed; notify once per observed transition
  useEffect(() => {
    if (!paired) return;
    const threads = environmentThreadShells.quietThreadShellsAtom;
    const observe = (memory: TvTaskAlertMemory, now: number) =>
      nextTvTaskAlerts(
        memory,
        registry.get(threads),
        registry.get(liveShellEnvironmentIdsAtom),
        now,
      );
    let memory = observe(new Map(), Date.now()).memory;
    const onSnapshot = () => {
      const now = Date.now();
      const next = observe(memory, now);
      memory = next.memory;
      if (!next.alerts.length) return;
      const replaced = new Set(next.alerts.map(({ key }) => key));
      const timed = next.alerts.map((alert) => ({ ...alert, expiresAt: now + ALERT_DURATION_MS }));
      setAlerts((current) =>
        [...current.filter(({ key }) => !replaced.has(key)), ...timed].slice(-3),
      );
      if (shouldPlay()) {
        void playNotificationSound(
          timed.some(({ kind }) => kind === "input") ? "input" : "completion",
          shouldPlay,
        );
      }
    };
    const stopThreads = registry.subscribe(threads, onSnapshot);
    const stopHosts = registry.subscribe(liveShellEnvironmentIdsAtom, onSnapshot);
    return () => {
      stopThreads();
      stopHosts();
    };
  }, [paired, registry, shouldPlay]);

  return { alerts, dismiss };
}

export function TvTaskAlertLayer({
  alerts,
  dismiss,
  onOpen,
}: {
  alerts: readonly TimedAlert[];
  dismiss: (alert: TimedAlert) => void;
  onOpen: (thread: ScopedThreadRef) => void;
}) {
  const projects = useProjects();
  return (
    <div
      data-tv-task-alert
      className="pointer-events-none absolute end-3 top-3 z-50 grid w-[min(33rem,calc(100%-1.5rem))] gap-2 text-tv-base 2xl:end-6 2xl:top-6"
    >
      {alerts.map((alert) => (
        <TvTaskAlertBanner
          key={alert.key}
          alert={alert}
          project={projects.find(
            (project) =>
              project.environmentId === alert.thread.environmentId &&
              project.id === alert.thread.projectId,
          )}
          dismiss={dismiss}
          onOpen={onOpen}
        />
      ))}
    </div>
  );
}

function TvTaskAlertBanner({
  alert,
  project,
  dismiss,
  onOpen,
}: {
  alert: TimedAlert;
  project: EnvironmentProject | undefined;
  dismiss: (alert: TimedAlert) => void;
  onOpen: (thread: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const completion = alert.kind === "completion";
  const Icon = completion ? CheckIcon : ShieldQuestionIcon;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- expire the banner at its wall-clock deadline, even if standby moves it to the top layer
  useEffect(() => {
    const timer = window.setTimeout(
      () => dismiss(alert),
      Math.max(0, alert.expiresAt - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [alert, dismiss]);

  return (
    <article className="pointer-events-auto silk-hairline-top flex min-w-0 items-center gap-3 rounded-2xl border border-(--silk-glass-border) bg-(--silk-surface-glass) bg-(image:--silk-settings-card-bg) px-3 py-2.5 text-tv-ink shadow-(--silk-floating-shadow) 2xl:px-4">
      {project ? (
        <ProjectFavicon project={project} className="size-9" />
      ) : (
        <FolderIcon className="size-7 shrink-0 text-(--silk-violet)" aria-hidden="true" />
      )}
      <div role="status" className="min-w-0 flex-1">
        <span
          className={cn(
            "inline-flex max-w-full items-center gap-1.5 rounded-full border border-current/30 px-2 py-0.5 text-xs font-semibold",
            completion ? "text-(--silk-green)" : "text-(--silk-amber)",
          )}
        >
          <Icon className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="truncate">
            {completion ? <T>Task completed</T> : <T>Approval needed</T>}
          </span>
        </span>
        <p className="truncate font-semibold" dir="auto">
          {alert.thread.title}
        </p>
      </div>
      <TvButton
        compact
        className="shrink-0"
        onClick={() => {
          dismiss(alert);
          onOpen(scopeThreadRef(alert.thread.environmentId, alert.thread.id));
        }}
      >
        <T>View thread</T>
      </TvButton>
      <TvButton
        compact
        className="shrink-0"
        aria-label={gt("Dismiss notification")}
        onClick={() => dismiss(alert)}
      >
        <XIcon className="size-4" aria-hidden="true" />
      </TvButton>
    </article>
  );
}
