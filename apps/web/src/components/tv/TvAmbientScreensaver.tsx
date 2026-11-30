import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { T, useGT, useLocale } from "gt-react";
import { MoonIcon, RadioIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useStableCallback } from "~/hooks/useStableCallback";
import { cn } from "~/lib/utils";
import { useProjects, useQuietThreadShells } from "~/state/entities";
import { useEnvironments, useEnvironmentProviders } from "~/state/environments";
import { AmbientSession, type AmbientMission, resolveAmbientThread } from "./TvAmbientSession";
import { AmbientIdleWall } from "./TvAmbientIdleWall";
import { AMBIENT_KICKER, AMBIENT_MUTED, useAmbientNow } from "./TvAmbientShared";
import { TvButton } from "./TvControls";
import { useVisibility } from "./tvAmbientVisibility";
import { collectTvMissionActivity } from "./tvMissionActivity";
import type { TvPreferences } from "./tvPreferences";
import "./tvAmbientMotion.css";

const OVERVIEW = "overview";

export default function TvAmbientScreensaver({
  intervalSeconds,
  overscanSafeArea,
  onWake,
  notifications,
}: {
  intervalSeconds: TvPreferences["screensaverIntervalSeconds"];
  overscanSafeArea: boolean;
  onWake: () => void;
  notifications: ReactNode;
}) {
  const gt = useGT();
  const threads = useQuietThreadShells();
  const projects = useProjects();
  const providers = useEnvironmentProviders();
  const { environments } = useEnvironments();
  const visible = useVisibility();
  const dialog = useRef<HTMLDialogElement>(null);
  const wake = useStableCallback(onWake);
  const listed = collectTvMissionActivity(threads);
  const resolveThread = (shell: EnvironmentThreadShell) =>
    resolveAmbientThread(shell, projects, providers.get(shell.environmentId));
  const missions = listed
    .flatMap(({ shell, active, activeChildren, finishedChildren }) =>
      active
        ? [
            {
              ...resolveThread(shell),
              children: activeChildren.map(resolveThread),
              finishedChildren,
            },
          ]
        : [],
    )
    .sort(
      (a, b) => b.shell.createdAt.localeCompare(a.shell.createdAt) || a.key.localeCompare(b.key),
    );
  const recent =
    missions.length > 0 && missions.length < 3
      ? listed
          .flatMap(({ shell, active }) => {
            const run = shell.latestRun;
            return !active && run?.status === "completed" && run.completedAt
              ? [{ shell, completedAt: run.completedAt }]
              : [];
          })
          .sort((a, b) => b.completedAt.localeCompare(a.completedAt))
          .slice(0, 3 - missions.length)
          .map(({ shell }) => ({ ...resolveThread(shell), children: [] }))
      : [];
  const connected = environments.some(
    (environment) => environment.entry.enabled && environment.connection.phase === "connected",
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the native dialog isolates and restores focus; consume the wake key before workspace shortcuts run
  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    element.showModal();
    const pressed = new Set<string>();
    function consumeKey(event: KeyboardEvent) {
      if (
        event.key !== "Escape" &&
        event.target instanceof Element &&
        event.target.closest("[data-tv-task-alert]")
      )
        return;
      if (event.key === "Tab") return;
      if (
        !pressed.has(event.key) &&
        (event.key === "Enter" || event.key === " ") &&
        event.target instanceof Element &&
        element?.contains(event.target) &&
        event.target.closest("button, a[href], input, select, textarea, [role=button]")
      )
        return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.type === "keydown") pressed.add(event.key);
      // Ignore the release of the key that opened standby, and let no key activate the restored focus.
      else if (pressed.delete(event.key)) wake();
    }
    window.addEventListener("keydown", consumeKey, true);
    window.addEventListener("keyup", consumeKey, true);
    return () => {
      window.removeEventListener("keydown", consumeKey, true);
      window.removeEventListener("keyup", consumeKey, true);
      element.close();
    };
  }, [wake]);

  return (
    <dialog
      ref={dialog}
      aria-label={gt("Ambient screensaver")}
      data-tv-ambient
      className={cn(
        "inset-0 m-0 size-full max-h-none max-w-none overflow-hidden border-0 bg-(--silk-frame-bg) text-sm 2xl:text-lg text-tv-ink backdrop:bg-transparent",
        overscanSafeArea ? "p-tv-overscan" : "p-tv-frame",
      )}
      onCancel={(event) => {
        event.preventDefault();
        wake();
      }}
      onClick={(event) => {
        if (event.target instanceof Element && event.target.closest("button, [data-tv-task-alert]"))
          return;
        event.preventDefault();
        event.stopPropagation();
        wake();
      }}
    >
      <div
        data-tv-ambient-frame
        className="relative mx-auto grid size-full min-w-0 grid-rows-[auto_minmax(0,1fr)_auto] gap-3 rounded-tv-chassis border border-tv-frame-edge bg-(image:--tv-ambient-frame-bg) px-7 py-4 shadow-(--silk-settings-card-shadow) 2xl:gap-5 2xl:px-11 2xl:py-7"
      >
        <AmbientHeader idle={missions.length === 0} connected={connected} />
        {missions.length ? (
          <AmbientCarousel
            missions={missions}
            recent={recent}
            intervalSeconds={intervalSeconds}
            visible={visible}
            onWake={wake}
          />
        ) : (
          <>
            <AmbientIdleWall threads={threads} projects={projects} />
            <AmbientDock onWake={wake} />
          </>
        )}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 z-40 rounded-[inherit] bg-black opacity-(--tv-dimming)"
        />
        {notifications}
      </div>
    </dialog>
  );
}

function AmbientHeader({ idle, connected }: { idle: boolean; connected: boolean }) {
  const locale = useLocale();
  const now = useAmbientNow();
  const time = new Intl.DateTimeFormat(locale, {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(now);
  const date = new Intl.DateTimeFormat(locale, { dateStyle: "full" }).format(now);
  return (
    <header className="flex min-w-0 items-center gap-4 border-b border-(--silk-soft-edge) pb-2.5 2xl:gap-6 2xl:pb-4">
      <span
        className="grid size-11 shrink-0 place-items-center rounded-xl border border-(--silk-glass-border) bg-(image:--silk-emblem-bg) text-lg font-bold shadow-(--silk-emblem-shadow) 2xl:size-16 2xl:text-2xl"
        aria-hidden="true"
      >
        Y3
      </span>
      <div className="min-w-0 flex-1">
        <p className={AMBIENT_KICKER}>
          <T>Ambient screensaver</T>
        </p>
        <h1 className="truncate text-xl leading-tight font-semibold tracking-tight 2xl:text-3xl">
          {idle ? <T>Standby data wall</T> : <T>Live workspace</T>}
        </h1>
      </div>
      <p className="flex min-w-0 items-center gap-2 rounded-full border border-(--silk-glass-border) bg-(--silk-surface-glass) px-3 py-1.5 text-sm 2xl:text-base">
        <RadioIcon
          aria-hidden="true"
          className={cn(
            "size-4 shrink-0",
            connected ? "text-(--silk-green)" : "text-(--silk-amber)",
          )}
        />
        <span className="truncate">
          {connected ? (
            idle ? (
              <T>All agents on standby</T>
            ) : (
              <T>Host online</T>
            )
          ) : (
            <T>Host offline</T>
          )}
        </span>
      </p>
      <div className="shrink-0 text-end leading-none tabular-nums">
        <time
          className={cn(
            "block font-light tracking-tighter",
            idle ? "text-6xl 2xl:text-8xl" : "text-4xl 2xl:text-6xl",
          )}
          dateTime={new Date(now).toISOString()}
        >
          {time}
        </time>
        <p className={`${AMBIENT_MUTED} mt-1 text-xs 2xl:text-sm`}>{date}</p>
      </div>
    </header>
  );
}

function AmbientCarousel({
  missions,
  recent,
  intervalSeconds,
  visible,
  onWake,
}: {
  missions: readonly AmbientMission[];
  recent: readonly AmbientMission[];
  intervalSeconds: TvPreferences["screensaverIntervalSeconds"];
  visible: boolean;
  onWake: () => void;
}) {
  const gt = useGT();
  const [selection, setSelection] = useState({ key: OVERVIEW, revision: 0 });
  const focus = missions.find((mission) => mission.key === selection.key);
  const current = focus?.key ?? OVERVIEW;
  if (current !== selection.key) setSelection({ key: current, revision: selection.revision + 1 });
  const advance = useStableCallback((key: string, revision: number) => {
    const index = missions.findIndex((mission) => mission.key === key);
    setSelection((previous) =>
      previous.revision === revision
        ? {
            key: missions[index + 1]?.key ?? OVERVIEW,
            revision: revision + 1,
          }
        : previous,
    );
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- synchronize the selected slide with the browser's foreground timer
  useEffect(() => {
    if (!visible) return;
    const timer = window.setTimeout(
      () => advance(current, selection.revision),
      intervalSeconds * 1000,
    );
    return () => window.clearTimeout(timer);
  }, [advance, current, intervalSeconds, selection.revision, visible]);

  function select(key: string) {
    setSelection(({ revision }) => ({ key, revision: revision + 1 }));
  }

  return (
    <>
      <AmbientSession key={current} missions={missions} recent={recent} focus={focus} />
      <AmbientDock onWake={onWake}>
        <div className="flex min-w-0 flex-col gap-2">
          <div
            className="h-0.5 w-full rounded-full bg-(--silk-surface-selected)"
            aria-hidden="true"
          >
            {visible ? (
              <span
                key={`${current}-${selection.revision}-${intervalSeconds}`}
                data-tv-ambient-motion="progress"
                className="block size-full origin-left rounded-full bg-(image:--silk-accent) shadow-(--silk-selection-mark)"
                style={{ animationDuration: `${intervalSeconds}s` }}
              />
            ) : null}
          </div>
          <div
            role="group"
            aria-label={gt("Standby slides")}
            className="flex min-w-0 gap-2 overflow-x-auto overscroll-contain [scrollbar-width:none]"
          >
            <TvButton
              compact
              className="shrink-0 rounded-full px-3"
              aria-pressed={current === OVERVIEW}
              onClick={() => select(OVERVIEW)}
            >
              <T>Overview</T>
            </TvButton>
            {missions.map((mission, index) => (
              <TvButton
                compact
                key={mission.key}
                className="shrink-0 rounded-full px-3"
                aria-label={gt("Live session: {title}", { title: mission.shell.title })}
                aria-pressed={current === mission.key}
                onClick={() => select(mission.key)}
              >
                <span className={AMBIENT_MUTED}>{index + 1}</span>
                <span className="max-w-36 truncate">
                  {mission.project?.title ?? mission.shell.title}
                </span>
              </TvButton>
            ))}
          </div>
        </div>
      </AmbientDock>
    </>
  );
}

function AmbientDock({ children, onWake }: { children?: ReactNode; onWake: () => void }) {
  return (
    <footer
      className={cn(
        "grid min-w-0 items-end gap-3",
        children ? "grid-cols-[minmax(0,1fr)_auto]" : "justify-end",
      )}
    >
      {children}
      <TvButton
        compact
        className="rounded-full"
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          onWake();
        }}
      >
        <MoonIcon className="size-4 shrink-0 text-(--silk-violet)" aria-hidden="true" />
        <T>Tap or press any key to wake</T>
      </TvButton>
    </footer>
  );
}
