/* oxlint-disable shadcn/no-unknown-classes -- the story's own stylesheet is in styles.ts */

import type { WrappedReport } from "@t3tools/shared/wrappedReport";
import { part, plural, T, useGT, useLocale } from "gt-react";
import { ChevronLeftIcon, ChevronRightIcon, PauseIcon, PlayIcon, RotateCwIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { observeResize } from "~/lib/observeResize";

import { Button } from "../ui/button";
import * as format from "./format";
import { type CardFrame, ensureWrappedFonts } from "./scene";
import { buildShareCard, exportShareCard, type ShareCardCopy } from "./shareCard";
import {
  AgentsSlide,
  AwaySlide,
  ENDING,
  FamiliesSlide,
  HandoffsSlide,
  HoursSlide,
  LaunchesSlide,
  LongestThreadSlide,
  LOOKS,
  MachinesSlide,
  MainModelSlide,
  PromptsPerDaySlide,
  RankingSlide,
  type SlideId,
  type SlideLook,
  slidesOf,
  SpendSlide,
  StartSlide,
  TitleSlide,
  WorkdaySlide,
} from "./slides";

import {
  CardStage,
  clamp,
  cssVars,
  finaleLayout,
  metrics,
  prefersReducedMotion,
  type ShareCardImage,
  type Vp,
} from "./stage";
import { WRAPPED_CSS } from "./styles";

const lookOf = (id: SlideId): SlideLook => (id === "finale" ? ENDING : LOOKS[id]);

const OPEN_MODAL_OVERLAY_SELECTOR = [
  '[role="dialog"][aria-modal="true"]:not([data-closed]):not([hidden])',
  '[role="alertdialog"]:not([data-closed]):not([hidden])',
  '[data-slot="alert-dialog-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="command-dialog-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="dialog-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="media-dialog-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="sheet-popup"]:is([data-open],[data-ending-style])',
].join(", ");

export function hasOpenWrappedOverlay(target: EventTarget | null): boolean {
  if (target instanceof Element && target.closest('[role="dialog"], [role="alertdialog"]')) {
    return true;
  }
  const doc = target instanceof Element ? target.ownerDocument : document;
  return doc.querySelector(OPEN_MODAL_OVERLAY_SELECTOR) !== null;
}

const slideVars = (look: SlideLook, vp: Vp) =>
  cssVars({
    "--hz-m": `${look.id === "finale" && vp.portrait ? finaleLayout(vp).edge : vp.m}px`,
    "--hg-bg": look.bg,
    "--hg-ink": look.ink,
    "--hg-dim": look.dim,
    "--hg-accent": look.accent,
    "--hg-chrome": look.dark ? "#F5F6F8" : "#111318",
    // The theme tokens the shared Button reads, so its controls take each slide's colours.
    "--background": "var(--hg-bg)",
    "--secondary": "color-mix(in srgb,var(--hg-bg) 84%,var(--hg-chrome))",
    "--contrast-secondary-foreground": "var(--hg-chrome)",
    "--contrast-ring": "var(--hg-chrome)",
    "--control-radius": "10px",
  });

function useShareCopy(report: WrappedReport): ShareCardCopy {
  const gt = useGT();
  const locale = useLocale();
  const days = report.mainModel?.ranking[0]?.days ?? 0;
  const place = report.rankings.find(({ stat }) => stat === "agentsAtOnce");
  const agents = Math.max(1, report.peakAgents);
  return {
    locale,
    mainModel: gt`My main model`,
    mainModelDays: gt`for ${plural(
      { count: days },
      {
        one: part`${{ formatted: format.count(days, locale) }} day`,
        other: part`${{ formatted: format.count(days, locale) }} days`,
      },
    )}`,
    prompts: gt`${plural({ count: report.prompts }, { one: "prompt", other: "prompts" })}`,
    longestThread: gt`${plural(
      { count: report.longestThread?.prompts ?? 0 },
      { one: "prompt in one thread", other: "prompts in one thread" },
    )}`,
    threads: gt`${plural({ count: report.settledThreads }, { one: "thread done", other: "threads done" })}`,
    agents: gt`${plural({ count: agents }, { one: "agent at once", other: "agents at once" })}`,
    agentsRank: place ? gt`Top ${{ percent: format.topPercent(place.topPercent, locale) }}` : null,
    activeDays: gt`${plural(
      { count: report.daily.length },
      { one: "active day", other: "active days" },
    )}`,
    workdayHours: gt`${plural(
      { count: Math.round(report.workday?.agentHours ?? 0) },
      { one: "agent hour in one day", other: "agent hours in one day" },
    )}`,
    busiestHour: gt`my busiest hour`,
    wrapped: gt`Wrapped ${{ year: String(report.year) }}`,
  };
}

export function WrappedStory({
  report,
  appearance,
  threadTitles,
  shareImage,
  saveImage,
  onToneChange,
  onClose,
}: {
  readonly report: WrappedReport;
  readonly appearance: CardFrame;
  /** Titles by thread id, for the slides that show one while a pointer is on it. */
  readonly threadTitles?: Readonly<Record<string, string>> | undefined;
  readonly shareImage?: ShareCardImage | undefined;
  readonly saveImage?: ShareCardImage | undefined;
  /** Tells an app around the page whether its status bar needs light text. */
  readonly onToneChange?: ((dark: boolean) => void) | undefined;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const canvasRef = useRef<HTMLDivElement>(null);
  const [vp, setVp] = useState(() => metrics(window.innerWidth, window.innerHeight));
  const [at, setAt] = useState(() => ({ index: 0, run: 1 }));
  const shareCopy = useShareCopy(report);
  const slides = slidesOf(report);
  const last = slides.length - 1;
  const [curtain, setCurtain] = useState<{
    look: SlideLook;
    dir: "next" | "prev";
    run: number;
  } | null>(null);
  const [paused, setPaused] = useState(prefersReducedMotion);
  const [frame, setFrame] = useState<CardFrame>(appearance);
  const [, setFontsReady] = useState(false);
  const swipe = useRef<{ x: number; y: number } | null>(null);

  const id = slides[at.index]!;
  const look = lookOf(id);

  const goTo = useStableCallback((next: number) => {
    const index = clamp(0, next, last);
    if (index === at.index) return;
    if (!prefersReducedMotion()) {
      setCurtain({ look, dir: index > at.index ? "next" : "prev", run: at.run });
    }
    setAt({ index, run: at.run + 1 });
  });
  const toggle = useStableCallback(() => {
    if (at.index === last) {
      setPaused(false);
      goTo(0);
    } else setPaused((value) => !value);
  });
  const step = useStableCallback((delta: number) => goTo(at.index + delta));
  const close = useStableCallback(onClose);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- slide sizes follow the measured canvas
  useEffect(() => {
    const element = canvasRef.current;
    if (!element) return;
    const read = () => setVp(metrics(element.clientWidth, element.clientHeight));
    read();
    return observeResize(element, read);
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the card measures its text, so it is drawn again once fonts load
  useEffect(() => {
    let alive = true;
    void ensureWrappedFonts().then(() => alive && setFontsReady(true));
    return () => {
      alive = false;
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- arrow, space and escape keys work wherever focus is
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      // The command palette and other dialogs open over the story and keep their own keys.
      if (hasOpenWrappedOverlay(event.target)) return;
      if (event.key === "Escape") close();
      else if (event.key === "ArrowRight") step(1);
      else if (event.key === "ArrowLeft") step(-1);
      else if (event.key === " ") {
        // A control reached with Tab keeps its own Space.
        if (document.activeElement?.closest("button, a[href], input, select, textarea")) return;
        toggle();
      } else return;
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener("keydown", onKey, { capture: true });
    return () => window.removeEventListener("keydown", onKey, { capture: true });
  }, [close, step, toggle]);

  const tellTone = useStableCallback((dark: boolean) => onToneChange?.(dark));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the phone's status bar follows the slide's colour
  useEffect(() => tellTone(look.dark), [look.dark, tellTone]);
  const threadTitle = (threadId: string) => threadTitles?.[threadId];
  const props = { report, vp, look, threadTitle };

  const slide = () => {
    switch (id) {
      case "start":
        return <StartSlide {...props} />;
      case "families":
        return <FamiliesSlide {...props} />;
      case "mainModel":
        return <MainModelSlide {...props} />;
      case "spend":
        return <SpendSlide {...props} />;
      case "machines":
        return <MachinesSlide {...props} />;
      case "launches":
        return <LaunchesSlide {...props} />;
      case "handoffs":
        return <HandoffsSlide {...props} />;
      case "hours":
        return <HoursSlide {...props} />;
      case "promptsPerDay":
        return <PromptsPerDaySlide {...props} />;
      case "ranking":
        return <RankingSlide {...props} />;
      case "agents":
        return <AgentsSlide {...props} />;
      case "away":
        return <AwaySlide {...props} />;
      case "longestThread":
        return <LongestThreadSlide {...props} />;
      case "workday":
        return <WorkdaySlide {...props} />;
      case "title":
        return <TitleSlide {...props} />;
      case "finale": {
        const layout = vp.portrait ? "port" : "land";
        return (
          <CardStage
            year={report.year}
            vp={vp}
            scene={buildShareCard(report, layout, frame, shareCopy)}
            caption={gt`See you next year.`}
            frame={frame}
            setFrame={setFrame}
            exportPng={() => exportShareCard(report, layout, frame, shareCopy)}
            shareImage={shareImage}
            saveImage={saveImage}
            onBack={() => step(-1)}
            onReplay={toggle}
            onClose={close}
          />
        );
      }
    }
  };

  const hideTransport = id === "finale" && !finaleLayout(vp).bar;

  return (
    <div
      className="hz-root hg-root"
      lang={locale}
      onClick={(event) => {
        // A pointer click must not leave a control focused, or the next Space presses it again.
        if (event.detail > 0 && document.activeElement instanceof HTMLButtonElement) {
          document.activeElement.blur();
        }
      }}
    >
      <style>{WRAPPED_CSS}</style>
      <div
        ref={canvasRef}
        className="hz-canvas"
        data-slide={id}
        data-tone={look.dark ? "dark" : "light"}
        style={slideVars(look, vp)}
        onPointerDown={(event) => {
          swipe.current = (event.target as Element).closest("button")
            ? null
            : { x: event.clientX, y: event.clientY };
        }}
        onPointerUp={(event) => {
          const start = swipe.current;
          swipe.current = null;
          if (!start) return;
          const dx = event.clientX - start.x;
          if (Math.abs(dx) > 44 && Math.abs(dx) > Math.abs(event.clientY - start.y) * 1.3) {
            step(dx < 0 ? 1 : -1);
          }
        }}
        onPointerCancel={() => {
          swipe.current = null;
        }}
      >
        <div key={at.run} className="hz-beat">
          {slide()}
        </div>

        <div className="hg-chrome">
          {hideTransport ? null : (
            <div className="hz-transport [--control-radius:999px]">
              <Button
                variant="secondary"
                size="touch"
                onClick={() => (at.index === 0 ? close() : step(-1))}
              >
                <ChevronLeftIcon />
                <T>Back</T>
              </Button>
              {at.index === last ? null : (
                <Button variant="secondary" size="touch" aria-pressed={paused} onClick={toggle}>
                  <span className="absolute inset-0 overflow-hidden rounded-[inherit]">
                    <span
                      key={at.run}
                      className={`hz-pill-prog run${paused ? " hold" : ""}`}
                      style={{ background: look.accent, ...cssVars({ "--dur": `${look.dur}ms` }) }}
                      onAnimationEnd={() => step(1)}
                    />
                  </span>
                  {paused ? <PlayIcon /> : <PauseIcon />}
                  {paused ? gt`Play` : gt`Pause`}
                </Button>
              )}
              {at.index === last ? (
                <Button variant="secondary" size="touch" onClick={toggle}>
                  <T>Replay</T>
                  <RotateCwIcon />
                </Button>
              ) : (
                <Button variant="secondary" size="touch" onClick={() => step(1)}>
                  <T>Next</T>
                  <ChevronRightIcon />
                </Button>
              )}
            </div>
          )}
        </div>

        {curtain ? (
          <div
            key={curtain.run}
            className={`hg-curtain ${curtain.dir}`}
            style={slideVars(curtain.look, vp)}
            onAnimationEnd={(event) => {
              if (event.target === event.currentTarget) setCurtain(null);
            }}
          >
            <div className="hg-curtain-inner" />
          </div>
        ) : null}
      </div>
    </div>
  );
}
