/* oxlint-disable shadcn/no-unknown-classes -- The chapters own their palette */

import type { WrappedFamily } from "@t3tools/contracts/wrapped";
import type { WrappedMachine } from "@t3tools/shared/wrappedMachines";
import { startedCurve, type WrappedReport, type WrappedTrend } from "@t3tools/shared/wrappedReport";
import { Num, part, Plural, plural, T, useGT, useLocale, Var } from "gt-react";
import {
  type CSSProperties,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { observeResize } from "~/lib/observeResize";

import { FAMILIES, familyColor, familyName, leadingFamily, Logo, shownFamilies } from "./families";
import { CITY_DONE, type City, layCity, paintCity, RECORD_AT, towerAt } from "./city";
import { MachineArt, machineAspect } from "./machineArt";
import { layLaps, middleOf, paintLaps, partAt } from "./laps";
import { formatHourLabel, measure } from "./scene";
import { clamp, d, prefersReducedMotion, smoothPath, transportBottom, type Vp } from "./stage";
import * as format from "./format";
import { blockAt, layThread, paintThread, type Thread } from "./thread";
import { useWrappedTitle } from "./titles";

export type SlideId =
  | "start"
  | "families"
  | "mainModel"
  | "spend"
  | "machines"
  | "launches"
  | "handoffs"
  | "hours"
  | "promptsPerDay"
  | "ranking"
  | "agents"
  | "away"
  | "longestThread"
  | "workday"
  | "title"
  | "finale";

export interface SlideLook {
  readonly id: SlideId;
  readonly dur: number;
  readonly bg: string;
  readonly ink: string;
  readonly dim: string;
  readonly accent: string;
  readonly dark: boolean;
}

export const LOOKS: Record<Exclude<SlideId, "finale">, SlideLook> = {
  start: {
    id: "start",
    dur: 7000,
    bg: "#F3F0E8",
    ink: "#0E1015",
    dim: "rgba(14,16,21,.66)",
    accent: "#153CC6",
    dark: false,
  },
  families: {
    id: "families",
    dur: 8000,
    bg: "#0F1117",
    ink: "#FFFFFF",
    dim: "rgba(255,255,255,.7)",
    accent: "#F08A5D",
    dark: true,
  },
  mainModel: {
    id: "mainModel",
    dur: 8000,
    bg: "#E4E9F7",
    ink: "#10142A",
    dim: "rgba(16,20,42,.68)",
    accent: "#B4461F",
    dark: false,
  },
  spend: {
    id: "spend",
    dur: 9000,
    bg: "#082A20",
    ink: "#F7F3E8",
    dim: "rgba(247,243,232,.72)",
    accent: "#6EE7B7",
    dark: true,
  },
  machines: {
    id: "machines",
    dur: 9000,
    bg: "#FFD02E",
    ink: "#1A1300",
    dim: "rgba(26,19,0,.74)",
    accent: "#1B33D1",
    dark: false,
  },
  launches: {
    id: "launches",
    dur: 8500,
    bg: "#8FD3FF",
    ink: "#05203A",
    dim: "rgba(5,32,58,.76)",
    accent: "#1B33D1",
    dark: false,
  },
  handoffs: {
    id: "handoffs",
    dur: 9000,
    bg: "#04392C",
    ink: "#F6F1E1",
    dim: "rgba(246,241,225,.76)",
    accent: "#7CF3C2",
    dark: true,
  },
  hours: {
    id: "hours",
    dur: 8000,
    bg: "#FFF3E2",
    ink: "#191412",
    dim: "rgba(25,20,18,.68)",
    accent: "#C2410C",
    dark: false,
  },
  promptsPerDay: {
    id: "promptsPerDay",
    dur: 7500,
    bg: "#B81D0C",
    ink: "#FFF6EC",
    dim: "rgba(255,246,236,.84)",
    accent: "#FFD9A0",
    dark: true,
  },
  ranking: {
    id: "ranking",
    dur: 8000,
    bg: "#2B1166",
    ink: "#F7F2FF",
    dim: "rgba(247,242,255,.76)",
    accent: "#F5C2FF",
    dark: true,
  },
  agents: {
    id: "agents",
    dur: 8500,
    bg: "#153CC6",
    ink: "#FFFFFF",
    dim: "rgba(255,255,255,.82)",
    accent: "#7DE3FF",
    dark: true,
  },
  away: {
    id: "away",
    dur: 9000,
    bg: "#BDF5D6",
    ink: "#06281D",
    dim: "rgba(6,40,29,.76)",
    accent: "#0A7A52",
    dark: false,
  },
  longestThread: {
    id: "longestThread",
    dur: 8000,
    bg: "#F2541B",
    ink: "#2A0B02",
    dim: "rgba(42,11,2,.8)",
    accent: "#FFF3E2",
    dark: false,
  },
  workday: {
    id: "workday",
    dur: 8500,
    bg: "#FFB8DA",
    ink: "#2B0A1E",
    dim: "rgba(43,10,30,.74)",
    accent: "#C4005F",
    dark: false,
  },
  title: {
    id: "title",
    dur: 7500,
    bg: "#3D1BA8",
    ink: "#F6F1FF",
    dim: "rgba(246,241,255,.8)",
    accent: "#DDFB4B",
    dark: true,
  },
};

/** The start page and the card. */
export const ENDING: SlideLook = {
  id: "finale",
  dur: 5000,
  bg: "#D5C4FF",
  ink: "#1C1036",
  dim: "rgba(28,16,54,.72)",
  accent: "#3B1A9E",
  dark: false,
};

/**
 * What the machines slide can say: how much of all spend was in T3 Code, or the least it was when
 * other tools could not be counted everywhere. Without them it is the person's place among others,
 * else which machine spent the most, as the spend slide has already told T3 Code's total.
 */
function machinesStory({
  machines,
  spend,
}: WrappedReport): "share" | "atLeast" | "place" | "most" | null {
  if (!machines || !spend) return null;
  if (machines.list.every(({ isComplete }) => isComplete)) return "share";
  if (machines.countsOtherTools) return "atLeast";
  if (spend.topPercent !== undefined) return "place";
  return machines.list.length > 1 ? "most" : null;
}

/** Which slides a year has enough history for, in order. */
export function slidesOf(report: WrappedReport): ReadonlyArray<SlideId> {
  const story = report.families ? familyStory(report.families) : null;
  const showAgents = report.peakAgents >= 2 && report.peak && !report.away && !report.workday;
  return [
    "start",
    ...(story ? (["families"] as const) : []),
    ...(report.mainModel ? (["mainModel"] as const) : []),
    ...(report.spend ? (["spend"] as const) : []),
    ...(machinesStory(report) ? (["machines"] as const) : []),
    ...(report.launches ? (["launches"] as const) : []),
    ...(report.handoffs?.length ? (["handoffs"] as const) : []),
    ...(report.hours ? (["hours"] as const) : []),
    ...(report.promptsPerDay ? (["promptsPerDay"] as const) : []),
    ...(bestRanking(report) ? (["ranking"] as const) : []),
    ...(showAgents ? (["agents"] as const) : []),
    ...(report.away ? (["away"] as const) : []),
    ...(report.longestThread ? (["longestThread"] as const) : []),
    ...(report.workday ? (["workday"] as const) : []),
    ...(report.prompts > 0 ? (["title"] as const) : []),
    "finale",
  ];
}

export interface SlideProps {
  readonly report: WrappedReport;
  readonly vp: Vp;
  readonly look: SlideLook;
  /** Names a thread to the person pointing at it. Unknown on phones, where nothing can point. */
  readonly threadTitle: (threadId: string) => string | undefined;
}

/** Slows down like a wheel that stops. */
const easeOut = (t: number) => 1 - (1 - t) ** 4;

/** Moves to the next line in one piece, and only breaks when no line is wide enough for it. */
function Key({ children }: { readonly children: ReactNode }) {
  return <span style={{ color: "var(--hg-accent)", display: "inline-block" }}>{children}</span>;
}

function Count({
  to,
  ms = 140,
  dur = 950,
  ease = easeOut,
  fmt,
}: {
  readonly to: number;
  readonly ms?: number;
  readonly dur?: number;
  readonly ease?: (t: number) => number;
  readonly fmt?: (v: number) => string;
}) {
  const spanRef = useRef<HTMLSpanElement>(null);
  const formatValue = useStableCallback((value: number) =>
    fmt ? fmt(value) : Math.round(value).toLocaleString("en-US"),
  );
  const initialVal = prefersReducedMotion() ? to : 0;
  const initialText = fmt ? fmt(initialVal) : Math.round(initialVal).toLocaleString("en-US");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drive one-shot 120fps requestAnimationFrame count-up directly on the DOM text node without React re-renders
  useEffect(() => {
    const el = spanRef.current;
    if (!el) return;
    if (prefersReducedMotion()) {
      el.textContent = formatValue(to);
      return;
    }
    let raf = 0;
    let start = 0;
    let lastText = el.textContent ?? "";
    const tick = (now: number) => {
      if (!start) start = now;
      const t = clamp(0, (now - start - ms) / dur, 1);
      const nextText = formatValue(to * ease(t));
      if (nextText !== lastText) {
        lastText = nextText;
        el.textContent = nextText;
      }
      if (t < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [to, ms, dur, ease, formatValue]);

  return <span ref={spanRef}>{initialText}</span>;
}

/** A total that counts up inside a sentence. The final number holds the width. */
function Total({ value }: { readonly value: number }) {
  const locale = useLocale();
  const shown = Math.round(value);
  return (
    <span
      style={{
        position: "relative",
        display: "inline-block",
        whiteSpace: "nowrap",
        fontVariantNumeric: "tabular-nums",
      }}
    >
      <span aria-hidden="true" style={{ visibility: "hidden" }}>
        {format.count(shown, locale)}
      </span>
      <span style={{ position: "absolute", inset: 0, textAlign: "right" }}>
        <Count to={shown} ms={300} dur={1500} fmt={(n) => format.count(Math.round(n), locale)} />
      </span>
    </span>
  );
}

/** How long the ranking slide takes to rule everyone else out. */
const OUT_DELAY = 650;
const OUT_DURATION = 2100;

/** Counts the marks a sweep has passed. `marks` are places on its way, from 0 to 1. */
function Passed({
  marks,
  delay,
  duration,
  zeros = false,
}: {
  readonly marks: ReadonlyArray<number>;
  /** Fills the empty places with faint zeros, for a count inside a sentence. */
  readonly zeros?: boolean;
  readonly delay: number;
  readonly duration: number;
}) {
  const locale = useLocale();
  const ref = useRef<HTMLSpanElement>(null);
  const zerosRef = useRef<HTMLSpanElement>(null);
  const sorted = [...marks].sort((a, b) => a - b).join(" ");
  const total = format.count(marks.length, locale);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- one pass of requestAnimationFrame writes the text, so the slide does not render on every frame
  useEffect(() => {
    const element = ref.current;
    if (!element || prefersReducedMotion()) return;
    const places = sorted.split(" ").map(Number);
    let frame = 0;
    let start = 0;
    const tick = (now: number) => {
      if (start === 0) start = now;
      const at = (now - start - delay) / duration;
      const shown =
        at >= 1 ? total : format.count(places.filter((place) => place <= at).length, locale);
      element.textContent = shown;
      if (zerosRef.current) {
        zerosRef.current.textContent = "0".repeat(Math.max(0, total.length - shown.length));
      }
      if (at < 1) frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [sorted, total, delay, duration, locale]);
  // The final number holds the width, so the words after it stay put.
  return (
    <span
      style={{
        position: "relative",
        display: "inline-block",
        whiteSpace: "nowrap",
        fontVariantNumeric: "tabular-nums",
      }}
    >
      <span aria-hidden="true" style={{ visibility: "hidden" }}>
        {total}
      </span>
      <span style={{ position: "absolute", inset: 0, textAlign: "right" }}>
        {zeros ? <span ref={zerosRef} aria-hidden="true" style={{ opacity: 0.22 }} /> : null}
        <span ref={ref}>{prefersReducedMotion() ? total : format.count(0, locale)}</span>
      </span>
    </span>
  );
}

const headlineSize = ({ w, h, portrait }: Vp) =>
  portrait
    ? clamp(36, Math.min(w * 0.122, h * 0.066), 84)
    : clamp(40, Math.min(w * 0.063, h * 0.112), 132);

/** One sentence on top and one chart that takes all the room left above the controls. */
function Slide({
  vp,
  title,
  line,
  rank,
  countdown = false,
  bleed = false,
  children,
}: {
  readonly vp: Vp;
  readonly title: ReactNode;
  readonly line?: ReactNode;
  readonly rank?: number | undefined;
  /** The place starts at 100% and falls to its own number. */
  readonly countdown?: boolean;
  /** The chart runs to both edges of the screen. */
  readonly bleed?: boolean;
  readonly children: ReactNode;
}) {
  const locale = useLocale();
  const { h, m, portrait } = vp;
  return (
    <div
      className="hz-abs"
      style={{
        inset: `${vp.top}px 0 ${Math.round(transportBottom(h) + 48 + (portrait ? 26 : 22))}px`,
        display: "flex",
        flexDirection: "column",
      }}
    >
      <div style={{ padding: `0 ${m}px`, flex: "none" }}>
        <h2
          style={{
            margin: 0,
            marginLeft: "-0.03em",
            fontSize: headlineSize(vp),
            fontWeight: 700,
            lineHeight: 1,
            letterSpacing: "-0.05em",
            textWrap: "balance",
            maxWidth: portrait ? undefined : "15.5em",
          }}
        >
          <span className="hz-mask">
            <span className="hz-up" style={d(120)}>
              {title}
            </span>
          </span>
        </h2>
        {line || rank !== undefined ? (
          <div
            className="hz-fade"
            style={{
              display: "flex",
              flexWrap: "wrap",
              alignItems: "center",
              gap: portrait ? "10px 12px" : "10px 18px",
              marginTop: portrait ? 14 : clamp(10, h * 0.02, 22),
              ...d(320),
            }}
          >
            <p className="hz-statement">
              {rank === undefined ? null : (
                <>
                  <b style={{ color: "var(--hg-accent)" }}>
                    <T>
                      Top{" "}
                      <Var>
                        {countdown ? (
                          <Count
                            to={100 - rank}
                            ms={OUT_DELAY}
                            dur={OUT_DURATION}
                            fmt={(out) => format.topPercent(100 - out, locale)}
                          />
                        ) : (
                          format.topPercent(rank, locale)
                        )}
                      </Var>
                      .
                    </T>
                  </b>{" "}
                </>
              )}
              {line}
            </p>
          </div>
        ) : null}
      </div>
      <div
        style={{
          flex: 1,
          minHeight: 0,
          display: "flex",
          flexDirection: "column",
          marginTop: clamp(16, h * 0.034, 40),
          padding: bleed ? undefined : `0 ${m}px`,
        }}
      >
        {children}
      </div>
    </div>
  );
}

const labelSize = (vp: Vp) => (vp.portrait ? 13 : clamp(13, vp.w * 0.0112, 18));

function Label({
  vp,
  strong = false,
  style,
  children,
}: {
  readonly vp: Vp;
  readonly strong?: boolean;
  readonly style?: CSSProperties | undefined;
  readonly children: ReactNode;
}) {
  return (
    <span
      style={{
        fontSize: labelSize(vp),
        fontWeight: 600,
        lineHeight: 1.2,
        letterSpacing: "-0.01em",
        whiteSpace: "nowrap",
        color: strong ? "var(--hg-ink)" : "var(--hg-dim)",
        ...style,
      }}
    >
      {children}
    </span>
  );
}

const WITH_LOGO = { display: "inline-flex", alignItems: "baseline", gap: "0.4em" } as const;

/** A name in a headline behind its logo, which stands as tall as the capitals. */
function Named({
  family,
  dark = false,
  color = familyColor(family, dark),
  long = false,
  children,
}: {
  readonly family: WrappedFamily;
  readonly dark?: boolean;
  readonly color?: string;
  /** A name that can be wider than a phone. It breaks only when it has no line it fits on. */
  readonly long?: boolean;
  readonly children: ReactNode;
}) {
  return (
    <span
      style={{
        color,
        ...(long
          ? {
              display: "inline-block",
              maxWidth: "100%",
              overflowWrap: "break-word",
              // Balanced lines would split "GPT-5.3" at its hyphen.
              textWrap: "wrap",
            }
          : { whiteSpace: "nowrap" }),
      }}
    >
      <Logo
        family={family}
        style={{
          display: "inline-block",
          width: "0.76em",
          height: "0.76em",
          marginRight: "0.16em",
          verticalAlign: "-0.02em",
        }}
      />
      {children}
    </span>
  );
}

/** Labels under a row of columns. Drops every other one when they would touch. */
function Axis({
  vp,
  labels,
  strong,
}: {
  readonly vp: Vp;
  readonly labels: ReadonlyArray<string>;
  readonly strong?: ReadonlySet<number>;
}) {
  const room = (vp.w - vp.m * 2) / labels.length;
  const longest = Math.max(...labels.map((label) => label.length));
  const every = Math.max(1, Math.ceil((longest * labelSize(vp) * 0.6 + 6) / room));
  const near = (index: number) =>
    strong !== undefined && [...strong].some((at) => at !== index && Math.abs(at - index) < every);
  return (
    <div style={{ display: "flex", flex: "none", marginTop: 10 }}>
      {labels.map((label, index) => (
        <span
          key={label + String(index)}
          style={{ flex: 1, minWidth: 0, display: "flex", justifyContent: "center" }}
        >
          {strong?.has(index) || (index % every === 0 && !near(index)) ? (
            <Label vp={vp} strong={strong?.has(index) ?? false}>
              {label}
            </Label>
          ) : null}
        </span>
      ))}
    </div>
  );
}

const barLabel = (start: string, report: WrappedReport, locale: string) =>
  report.unit === "month" ? format.shortMonth(start, locale) : format.shortDay(start, locale);

/* ───────────────────────── Start ───────────────────────── */

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

function FirstPromptsSlide({ report, vp }: SlideProps) {
  const locale = useLocale();
  const since = report.since!;
  const last = Date.parse(report.daily.at(-1)!.day);
  // A line for each day of a week at least, so one or two days are not giant blocks.
  const from = Math.min(Date.parse(since), last - 6 * DAY_MS);
  const days = Math.round((last - from) / DAY_MS) + 1;
  // One line per day gets thinner than a pixel on a phone, so days share a line there.
  const lines = Math.min(days, Math.floor(vp.w / (vp.portrait ? 4 : 5)));
  const heights = Array.from({ length: lines }, () => 0);
  const lineOf = (day: string) =>
    Math.floor((Math.round((Date.parse(day) - from) / DAY_MS) * lines) / days);
  for (const { day, prompts } of report.daily) {
    heights[lineOf(day)] = Math.max(heights[lineOf(day)]!, prompts);
  }
  const most = Math.max(...heights);
  return (
    <Slide
      vp={vp}
      bleed
      title={
        <T>
          <Key>
            <Var>
              <Total value={report.prompts} />
            </Var>{" "}
            <Plural n={report.prompts} one="prompt">
              prompts
            </Plural>
          </Key>{" "}
          since <Var>{format.longDay(since, locale)}</Var>.
        </T>
      }
    >
      <div
        aria-hidden="true"
        style={{
          flex: 1,
          minHeight: 0,
          display: "flex",
          alignItems: "flex-end",
          gap: vp.portrait ? 1.5 : 2,
          borderBottom: "4px solid var(--hg-ink)",
        }}
      >
        {heights.map((value, index) => (
          <span
            // oxlint-disable-next-line react/no-array-index-key -- lines are fixed places in the year
            key={index}
            className="hz-growy"
            style={{
              flex: 1,
              height: value === 0 ? 0 : `${Math.max(1.5, (value / most) ** 0.75 * 100)}%`,
              background: index === lineOf(since) ? "var(--hg-accent)" : "var(--hg-ink)",
              ...d(200 + Math.round((index / lines) * 420)),
            }}
          />
        ))}
      </div>
      <div
        className="hz-fade"
        style={{
          display: "flex",
          justifyContent: "space-between",
          padding: `10px ${vp.m}px 0`,
          ...d(700),
        }}
      >
        {from === Date.parse(since) ? (
          <Label vp={vp} strong style={{ color: "var(--hg-accent)" }}>
            {format.shortDay(since, locale)}
          </Label>
        ) : (
          <Label vp={vp}>{format.shortDay(from, locale)}</Label>
        )}
        <Label vp={vp}>{format.shortDay(last, locale)}</Label>
      </div>
    </Slide>
  );
}

/** The share of people who had started by each day of the year, eased over a week. */
const JOINED = (() => {
  const curve = startedCurve();
  const at = (day: number) => {
    const next = Math.max(
      1,
      curve.findIndex((point) => point.day >= day),
    );
    const [from, to] = [curve[next - 1]!, curve[next]!];
    return from.share + ((to.share - from.share) * (day - from.day)) / (to.day - from.day);
  };
  const last = curve.at(-1)!.day;
  return Array.from({ length: last + 1 }, (_, day) => {
    const reach = Math.min(4, day, last - day);
    let sum = 0;
    for (let near = day - reach; near <= day + reach; near += 1) sum += at(near);
    return sum / (reach * 2 + 1);
  });
})();
const MILESTONES = [0.01, 0.1, 0.25, 0.5];

/**
 * Bars are the square root of the share, or ten quiet months would lie flat beside the last two.
 * The milestones say the real shares.
 */
const joinedHeight = (share: number) => Math.sqrt(share) * 86;

function StartedSlide({ report, vp }: SlideProps) {
  const locale = useLocale();
  const since = report.since!;
  const jan1 = Date.parse(`${report.year}-01-01`);
  const mine = Math.round((Date.parse(since) - jan1) / DAY_MS);
  const bars = Math.min(JOINED.length, Math.floor(vp.w / (vp.portrait ? 5 : 6.5)));
  const dayOf = (bar: number) => Math.round((bar / (bars - 1)) * (JOINED.length - 1));
  const own = Math.round((mine / (JOINED.length - 1)) * (bars - 1));
  const x = (day: number) => ((day + 0.5) / JOINED.length) * 100;
  const big = vp.portrait ? 24 : clamp(24, vp.w * 0.024, 40);
  // Labels stand to the left of their point, so one near the viewer's own mark would cover it.
  const gap = vp.portrait ? 34 : 16;
  const milestones = MILESTONES.map((share) => ({
    share,
    day: JOINED.findIndex((value) => value >= share),
  })).filter(({ day, share }) => x(day) - x(mine) > gap && (!vp.portrait || share !== 0.25));
  const late = x(mine) > 55;
  return (
    <Slide
      vp={vp}
      bleed
      title={
        <T>
          You started before{" "}
          <Key>
            <Var>{format.percent(report.startedBeforePercent! / 100, locale)}</Var>
          </Key>{" "}
          of people.
        </T>
      }
      line={
        <T>
          You’ve sent{" "}
          <b>
            <Var>
              <Total value={report.prompts} />
            </Var>
          </b>{" "}
          prompts since.
        </T>
      }
    >
      <div style={{ position: "relative", flex: 1, minHeight: 0 }}>
        <div
          aria-hidden="true"
          style={{
            position: "absolute",
            inset: 0,
            display: "flex",
            alignItems: "flex-end",
            gap: 2,
          }}
        >
          {Array.from({ length: bars }, (_, bar) => (
            <span
              key={bar}
              className="wr-day"
              style={{
                flex: 1,
                height:
                  bar === own
                    ? `${Math.max(48, joinedHeight(JOINED[dayOf(bar)]!) + 14)}%`
                    : `max(3px, ${joinedHeight(JOINED[dayOf(bar)]!)}%)`,
                background:
                  bar === own
                    ? "var(--hg-accent)"
                    : bar < own
                      ? "color-mix(in srgb,var(--hg-ink) 24%,var(--hg-bg))"
                      : "var(--hg-ink)",
                ...d(bar === own ? 200 : 420 + Math.round((bar / bars) * 1300)),
              }}
            />
          ))}
        </div>
        <div
          className="hz-lit"
          style={{
            position: "absolute",
            bottom: `${Math.max(48, joinedHeight(JOINED[mine] ?? 1) + 14)}%`,
            transform: "translateY(100%)",
            ...(late
              ? { right: `calc(${100 - x(mine)}% + 12px)` }
              : { left: `calc(${x(mine)}% + 12px)` }),
            ...d(420),
          }}
        >
          <ChartMark
            vp={vp}
            size={big}
            color="var(--hg-accent)"
            detail={format.longDay(since, locale)}
          >
            <T>You</T>
          </ChartMark>
        </div>
        {milestones.map(({ share, day }) => (
          <div
            key={share}
            className="hz-lit"
            style={{
              position: "absolute",
              right: `calc(${100 - x(day)}% + 6px)`,
              bottom: `calc(${joinedHeight(share)}% + 8px)`,
              textAlign: "right",
              ...d(620 + Math.round((day / JOINED.length) * 1300)),
            }}
          >
            <ChartMark
              vp={vp}
              size={big}
              detail={format.shortDay(
                new Date(jan1 + day * DAY_MS).toISOString().slice(0, 10),
                locale,
              )}
            >
              {format.percent(share, locale)}
            </ChartMark>
          </div>
        ))}
      </div>
      <div style={{ padding: `12px ${vp.m}px 0`, flex: "none" }}>
        <Label vp={vp}>
          <T>How many of today’s people were already here</T>
        </Label>
      </div>
    </Slide>
  );
}

/** A short word or number on a chart, with a small line under it. */
function ChartMark({
  vp,
  size,
  color = "var(--hg-ink)",
  detail,
  children,
}: {
  readonly vp: Vp;
  readonly size: number;
  readonly color?: string;
  readonly detail: string;
  readonly children: ReactNode;
}) {
  return (
    <span style={{ display: "flex", flexDirection: "column", gap: 3 }}>
      <Label
        vp={vp}
        style={{ color, fontSize: size, fontWeight: 700, lineHeight: 1, letterSpacing: "-0.045em" }}
      >
        {children}
      </Label>
      <Label vp={vp}>{detail}</Label>
    </span>
  );
}

export function StartSlide(props: SlideProps) {
  return props.report.startedBeforePercent === undefined ? (
    <FirstPromptsSlide {...props} />
  ) : (
    <StartedSlide {...props} />
  );
}

/* ───────────────────────── Families ───────────────────────── */

/** Who led each period, and how often that changed. Null when an unnamed lab led. */
function familyStory(families: NonNullable<WrappedReport["families"]>) {
  const led = families.flatMap(({ start, shares }) =>
    shares ? [{ start, family: leadingFamily(shares) }] : [],
  );
  if (led.length === 0 || led.some(({ family }) => family === "other")) return null;
  const switches = led.filter(
    (entry, index) => index > 0 && entry.family !== led[index - 1]!.family,
  );
  const leaders = FAMILIES.filter((family) => led.some((entry) => entry.family === family)).sort(
    (a, b) =>
      led.filter((entry) => entry.family === b).length -
      led.filter((entry) => entry.family === a).length,
  );
  return { first: led[0]!.family, switches, leaders };
}

export function FamiliesSlide({ report, vp }: SlideProps) {
  const locale = useLocale();
  const families = report.families!;
  const { first, switches, leaders } = familyStory(families)!;
  const name = (family: WrappedFamily) => (
    <Named family={family} dark>
      {familyName(family)}
    </Named>
  );
  const roomy = (vp.w - vp.m * 2) / families.length > 46;
  const key = vp.portrait ? 17 : clamp(18, vp.w * 0.0185, 32);
  return (
    <Slide
      vp={vp}
      title={
        leaders.length < 2 ? (
          <T>
            You stuck with <Var>{name(first)}</Var>.
          </T>
        ) : switches.length === 1 ? (
          <T>
            <Var>{name(leaders[0]!)}</Var> or <Var>{name(leaders[1]!)}</Var>? You switched once.
          </T>
        ) : switches.length === 2 ? (
          <T>
            <Var>{name(leaders[0]!)}</Var> or <Var>{name(leaders[1]!)}</Var>? You switched twice.
          </T>
        ) : (
          <T>
            <Var>{name(leaders[0]!)}</Var> or <Var>{name(leaders[1]!)}</Var>? You switched{" "}
            <Plural
              n={switches.length}
              one={
                <>
                  <Num>{switches.length}</Num> time
                </>
              }
            >
              <Num>{switches.length}</Num> times
            </Plural>
            .
          </T>
        )
      }
    >
      <div
        className="hz-fade"
        style={{
          display: "flex",
          flexWrap: "wrap",
          gap: vp.portrait ? "4px 16px" : "8px 28px",
          marginBottom: vp.portrait ? 14 : 20,
          ...d(420),
        }}
      >
        {shownFamilies(families).map((family) => (
          <span
            key={family}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "0.4em",
              fontSize: key,
              color: familyColor(family, true),
            }}
          >
            {family === "other" ? (
              <span
                style={{
                  width: "0.7em",
                  height: "0.7em",
                  borderRadius: 4,
                  background: "currentColor",
                }}
              />
            ) : (
              <Logo family={family} />
            )}
            <Label vp={vp} strong style={{ fontSize: key, letterSpacing: "-0.025em" }}>
              {family === "other" ? <T>Others</T> : familyName(family)}
            </Label>
          </span>
        ))}
      </div>
      <div style={{ flex: 1, minHeight: 0, display: "flex", gap: vp.portrait ? 4 : 8 }}>
        {families.map(({ start, shares }, index) => {
          const lead = shares && leadingFamily(shares);
          return (
            <div
              key={start}
              className="hz-growy"
              style={{
                flex: 1,
                minWidth: 0,
                display: "flex",
                flexDirection: "column-reverse",
                gap: 3,
                ...d(220 + index * 40),
              }}
            >
              {shares
                ? FAMILIES.filter((family) => shares[family]).map((family) => (
                    <span
                      key={family}
                      style={{
                        flex: `${shares[family]} 0 0`,
                        minHeight: 2,
                        borderRadius: vp.portrait ? 4 : 7,
                        background: familyColor(family, true),
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        overflow: "hidden",
                      }}
                    >
                      {roomy && family === lead && shares[family]! >= 0.16 ? (
                        <Label vp={vp} style={{ color: "#14161D", fontWeight: 700 }}>
                          {format.percent(shares[family]!, locale)}
                        </Label>
                      ) : null}
                    </span>
                  ))
                : null}
            </div>
          );
        })}
      </div>
      <Axis vp={vp} labels={families.map(({ start }) => barLabel(start, report, locale))} />
    </Slide>
  );
}

/* ───────────────────────── Main model ───────────────────────── */

const SWEEP_DELAY = 350;
const SWEEP = 2300;

const modelColumn = (vp: Vp) => clamp(176, vp.w * 0.2, 320);

export function MainModelSlide({ report, vp }: SlideProps) {
  const locale = useLocale();
  const { days, ranking } = report.mainModel!;
  const [top, second] = ranking;
  const rows = ranking.slice(0, vp.h < 620 ? 4 : vp.portrait ? 6 : 5);
  const first = Date.parse(days[0]!.day);
  const span = Math.round((Date.parse(days.at(-1)!.day) - first) / DAY_MS) + 1;
  const tied = second?.days === top!.days;
  const placeOf = (day: string) => Math.round((Date.parse(day) - first) / DAY_MS) / span;
  const marksOf = (name: string) =>
    days.filter((entry) => entry.model === name).map(({ day }) => placeOf(day));
  return (
    <Slide
      vp={vp}
      title={
        <T>
          <Var>
            <Named family={top!.model.family} long>
              {top!.model.name}
            </Named>
          </Var>{" "}
          was your main model for{" "}
          <Plural
            n={top!.days}
            one={
              <>
                <Num>{top!.days}</Num> day
              </>
            }
          >
            <Var>
              <Passed marks={marksOf(top!.model.name)} delay={SWEEP_DELAY} duration={SWEEP} zeros />
            </Var>{" "}
            days
          </Plural>
          .
        </T>
      }
      line={
        tied ? (
          <T>
            So was{" "}
            <b>
              <Var>{second!.model.name}</Var>
            </b>
            .
          </T>
        ) : null
      }
    >
      <div
        style={{
          flex: 1,
          minHeight: 0,
          display: "flex",
          flexDirection: "column",
          gap: vp.portrait ? 12 : clamp(8, vp.h * 0.016, 18),
        }}
      >
        {rows.map(({ model }) => {
          const color = familyColor(model.family, false);
          return (
            <div
              key={model.name}
              style={{
                flex: 1,
                minHeight: 0,
                display: "flex",
                flexDirection: vp.portrait ? "column" : "row",
                alignItems: vp.portrait ? "stretch" : "center",
                gap: vp.portrait ? 5 : 20,
              }}
            >
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  gap: 12,
                  width: vp.portrait ? undefined : modelColumn(vp),
                  flex: "none",
                }}
              >
                <Label
                  vp={vp}
                  strong
                  style={{ ...WITH_LOGO, fontSize: labelSize(vp) + (vp.portrait ? 1 : 3) }}
                >
                  <Logo family={model.family} style={{ alignSelf: "center", color }} />
                  {model.name}
                </Label>
                <Label vp={vp} style={{ fontSize: labelSize(vp) + (vp.portrait ? 1 : 3) }}>
                  <Passed marks={marksOf(model.name)} delay={SWEEP_DELAY} duration={SWEEP} />
                </Label>
              </div>
              <div
                style={{
                  position: "relative",
                  flex: 1,
                  minHeight: 0,
                  alignSelf: "stretch",
                  borderRadius: 6,
                  overflow: "hidden",
                  background: "rgba(16,20,42,.08)",
                }}
              >
                {days
                  .filter((entry) => entry.model === model.name)
                  .map(({ day }) => {
                    const at = Math.round((Date.parse(day) - first) / DAY_MS);
                    return (
                      <span
                        key={day}
                        className="wr-day"
                        style={{
                          position: "absolute",
                          top: 0,
                          bottom: 0,
                          left: `${(at / span) * 100}%`,
                          width: `calc(${100 / span}% + 0.6px)`,
                          background: color,
                          ...d(SWEEP_DELAY + Math.round((at / span) * SWEEP)),
                        }}
                      />
                    );
                  })}
              </div>
            </div>
          );
        })}
      </div>
      <div
        style={{
          display: "flex",
          flex: "none",
          justifyContent: "space-between",
          marginTop: 10,
          marginLeft: vp.portrait ? 0 : modelColumn(vp) + 20,
        }}
      >
        <Label vp={vp}>{format.shortDay(days[0]!.day, locale)}</Label>
        <Label vp={vp}>{format.shortDay(days.at(-1)!.day, locale)}</Label>
      </div>
    </Slide>
  );
}

/* ───────────────────────── Spend (API value) ───────────────────────── */

const BILL_ART = {
  paperLight: "#DCF2E4",
  paperMid: "#C3E5D0",
  paperDark: "#9ECBAE",
  leafLight: "#C7E6D3",
  leafMid: "#A5D2B8",
  leafShade: "#86BA9D",
  line: "#134E38",
  ink: "#0B402D",
  sealFill: "#0D4833",
  sealInk: "#ECFAF2",
  bandTop: "#F8EBC9",
  bandFront: "#E4CF9D",
  bandFrontShade: "#D2B87F",
  bandEdge: "#B89A58",
  bandShadow: "rgba(5,30,21,.28)",
  restPaperLight: "#6E8B80",
  restPaperMid: "#59756B",
  restPaperDark: "#455E55",
  restLeafLight: "#5B766C",
  restLeafMid: "#496259",
  restLeafShade: "#3B524A",
  restLine: "#182D26",
  restInk: "#D9EBE4",
  restSealFill: "#203830",
} as const;

const BILL_JITTER = [0, 0.7, -0.5, 0.4, -0.8, 0.6, -0.3, 0.5, -0.6, 0.3] as const;

/** A crisp, proportion-true stack of engraved currency notes with a folded bank strap. */
function CashStack({
  id,
  layers,
  muted = false,
}: {
  readonly id: string;
  readonly layers: number;
  readonly muted?: boolean;
}) {
  const step = 5;
  const faceH = 74;
  const pad = 4;
  const stackH = layers * step;
  const totalH = faceH + stackH + pad * 2;
  const line = muted ? BILL_ART.restLine : BILL_ART.line;
  const ink = muted ? BILL_ART.restInk : BILL_ART.ink;
  const sealFill = muted ? BILL_ART.restSealFill : BILL_ART.sealFill;
  const showBand = !muted && layers >= 6;
  const paperGrad = `bill-paper-${id}`;
  const leafGrad = `bill-leaf-${id}`;
  const bandGrad = `bill-band-${id}`;

  return (
    <svg
      viewBox={`0 0 220 ${totalH}`}
      aria-hidden="true"
      style={{ display: "block", width: "100%", maxWidth: 248, height: "auto" }}
    >
      <defs>
        <linearGradient id={paperGrad} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor={muted ? BILL_ART.restPaperLight : BILL_ART.paperLight} />
          <stop offset="55%" stopColor={muted ? BILL_ART.restPaperMid : BILL_ART.paperMid} />
          <stop offset="100%" stopColor={muted ? BILL_ART.restPaperDark : BILL_ART.paperDark} />
        </linearGradient>
        <linearGradient id={leafGrad} x1="0%" y1="0%" x2="100%" y2="0%">
          <stop offset="0%" stopColor={muted ? BILL_ART.restLeafShade : BILL_ART.leafShade} />
          <stop offset="18%" stopColor={muted ? BILL_ART.restLeafLight : BILL_ART.leafLight} />
          <stop offset="82%" stopColor={muted ? BILL_ART.restLeafMid : BILL_ART.leafMid} />
          <stop offset="100%" stopColor={muted ? BILL_ART.restLeafShade : BILL_ART.leafShade} />
        </linearGradient>
        <linearGradient id={bandGrad} x1="0%" y1="0%" x2="0%" y2="100%">
          <stop offset="0%" stopColor={BILL_ART.bandFront} />
          <stop offset="100%" stopColor={BILL_ART.bandFrontShade} />
        </linearGradient>
      </defs>

      {/* Crisp stacked paper leaves from bottom up */}
      {Array.from({ length: layers }, (_, idx) => {
        const y = pad + stackH - idx * step;
        const dx = BILL_JITTER[idx % BILL_JITTER.length]!;
        return (
          <rect
            key={idx}
            x={6 + dx}
            y={y}
            width="208"
            height={faceH}
            rx="7"
            fill={`url(#${leafGrad})`}
            stroke={line}
            strokeWidth="1.05"
            strokeOpacity="0.88"
          />
        );
      })}

      {/* Top engraved banknote face */}
      <g transform={`translate(0, ${pad})`}>
        <rect
          x="6"
          y="0"
          width="208"
          height={faceH}
          rx="7"
          fill={`url(#${paperGrad})`}
          stroke={line}
          strokeWidth="1.6"
        />
        {/* Outer double currency frame */}
        <rect
          x="12"
          y="6"
          width="196"
          height={faceH - 12}
          rx="4"
          fill="none"
          stroke={ink}
          strokeWidth="1.4"
          strokeOpacity="0.72"
        />
        <rect
          x="15.5"
          y="9.5"
          width="189"
          height={faceH - 19}
          rx="2.5"
          fill="none"
          stroke={ink}
          strokeWidth="0.75"
          strokeOpacity="0.42"
        />
        {/* Subtle guilloche engraving lines */}
        {[22, 27, 32, 37, 42, 47, 52].map((ly) => (
          <line
            key={ly}
            x1="28"
            y1={ly}
            x2="192"
            y2={ly}
            stroke={ink}
            strokeWidth="0.55"
            strokeOpacity="0.14"
          />
        ))}
        {/* Four classic corner denomination cartouches */}
        {[
          [24, 18],
          [196, 18],
          [24, faceH - 18],
          [196, faceH - 18],
        ].map(([cx, cy]) => (
          <g key={`${cx}-${cy}`}>
            <ellipse
              cx={cx}
              cy={cy}
              rx="8.5"
              ry="6"
              fill={muted ? BILL_ART.restPaperLight : BILL_ART.paperLight}
              stroke={ink}
              strokeWidth="1"
              strokeOpacity="0.65"
            />
            <text
              x={cx}
              y={cy! + 3.4}
              textAnchor="middle"
              fill={ink}
              fontSize="9.5"
              fontWeight="800"
              fontFamily="ui-sans-serif, system-ui, sans-serif"
            >
              $
            </text>
          </g>
        ))}
        {/* Left & right treasury seal and serial-number engraving marks */}
        <circle
          cx="54"
          cy={faceH / 2}
          r="9"
          fill="none"
          stroke={ink}
          strokeWidth="1"
          strokeDasharray="2 1.5"
          strokeOpacity="0.45"
        />
        <circle
          cx="54"
          cy={faceH / 2}
          r="4.5"
          fill="none"
          stroke={ink}
          strokeWidth="0.9"
          strokeOpacity="0.45"
        />
        <line
          x1="150"
          y1="23"
          x2="178"
          y2="23"
          stroke={ink}
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeOpacity="0.32"
        />
        <circle
          cx="164"
          cy="43"
          r="7.5"
          fill="none"
          stroke={ink}
          strokeWidth="1"
          strokeOpacity="0.42"
        />
        {/* Center currency medallion */}
        <ellipse
          cx="110"
          cy={faceH / 2}
          rx="22"
          ry="18"
          fill={muted ? BILL_ART.restPaperLight : BILL_ART.paperLight}
          stroke={ink}
          strokeWidth="1.2"
          strokeOpacity="0.6"
        />
        <ellipse cx="110" cy={faceH / 2} rx="17" ry="13.5" fill={sealFill} />
        <text
          x="110"
          y={faceH / 2 + 6}
          textAnchor="middle"
          fill={BILL_ART.sealInk}
          fontSize="18"
          fontWeight="800"
          fontFamily="ui-sans-serif, system-ui, sans-serif"
        >
          $
        </text>
      </g>

      {/* Shaded 2-plane bank currency strap with soft cast shadow */}
      {showBand ? (
        <g>
          {/* Cast shadow next to strap */}
          <rect
            x="89"
            y={pad}
            width="42"
            height={faceH + stackH}
            rx="2"
            fill={BILL_ART.bandShadow}
          />
          {/* Top face of strap */}
          <rect
            x="92"
            y={pad - 0.5}
            width="36"
            height={faceH + 0.5}
            rx="1.5"
            fill={BILL_ART.bandTop}
            stroke={BILL_ART.bandEdge}
            strokeWidth="1.1"
          />
          {/* Folded front face of strap down the stack edge */}
          <rect
            x="92"
            y={pad + faceH}
            width="36"
            height={stackH + 0.5}
            rx="1"
            fill={`url(#${bandGrad})`}
            stroke={BILL_ART.bandEdge}
            strokeWidth="1.1"
          />
          {/* Fold crease highlight */}
          <line
            x1="92.5"
            y1={pad + faceH}
            x2="127.5"
            y2={pad + faceH}
            stroke={BILL_ART.bandEdge}
            strokeWidth="1.3"
          />
          {/* Subtle printed stripe lines on strap */}
          <line
            x1="97"
            y1={pad + 1}
            x2="97"
            y2={pad + faceH + stackH - 1}
            stroke={BILL_ART.bandEdge}
            strokeWidth="0.9"
            strokeOpacity="0.55"
          />
          <line
            x1="123"
            y1={pad + 1}
            x2="123"
            y2={pad + faceH + stackH - 1}
            stroke={BILL_ART.bandEdge}
            strokeWidth="0.9"
            strokeOpacity="0.55"
          />
          <text
            x="110"
            y={pad + faceH / 2 + 6}
            textAnchor="middle"
            fill={BILL_ART.ink}
            fontSize="16"
            fontWeight="800"
            fontFamily="ui-sans-serif, system-ui, sans-serif"
          >
            $
          </text>
        </g>
      ) : null}
    </svg>
  );
}

export function SpendSlide({ report, vp }: SlideProps) {
  const gt = useGT();
  const locale = useLocale();
  const spend = report.spend!;
  const columns = [
    ...spend.models.map(({ model, usd }) => ({
      key: model.name,
      family: model.family as WrappedFamily | null,
      label: model.name,
      usd,
      share: usd / Math.max(1, spend.totalUsd),
    })),
    ...(spend.restUsd >= 1
      ? [
          {
            key: "__rest__",
            family: null,
            label: gt`The rest`,
            usd: spend.restUsd,
            share: spend.restUsd / Math.max(1, spend.totalUsd),
          },
        ]
      : []),
  ];
  const maxUsd = Math.max(1, ...columns.map((column) => column.usd));
  const maxLayers = vp.portrait ? 18 : 26;
  const lastDay = report.daily.at(-1)?.day;
  const periodLabel =
    lastDay && lastDay !== spend.since
      ? format.longDays(spend.since, lastDay, locale)
      : format.longDay(spend.since, locale);

  return (
    <Slide
      vp={vp}
      title={
        <T>
          You ran at least{" "}
          <Key>
            <Count to={Math.round(spend.totalUsd)} fmt={(n) => format.dollars(n, locale)} />
          </Key>{" "}
          worth of agents in T3 Code.
        </T>
      }
      line={
        spend.contrast && spend.peakDay ? (
          <T>
            You married <Var>{familyName(spend.contrast.promptFamily)}</Var>, but{" "}
            <Var>{familyName(spend.contrast.spendFamily)}</Var> got{" "}
            <Var>{format.percent(spend.contrast.spendShare, locale)}</Var> of the money. Peak day:{" "}
            <b>
              <Var>{format.dollars(spend.peakDay.usd, locale)}</Var>
            </b>{" "}
            on <Var>{format.longDay(spend.peakDay.day, locale)}</Var>.
          </T>
        ) : spend.peakDay ? (
          <T>
            <Var>{periodLabel}</Var> at API prices. Peak day:{" "}
            <b>
              <Var>{format.dollars(spend.peakDay.usd, locale)}</Var>
            </b>{" "}
            on <Var>{format.longDay(spend.peakDay.day, locale)}</Var>.
          </T>
        ) : (
          <T>
            <Var>{periodLabel}</Var>, at API prices. Not what you paid.
          </T>
        )
      }
    >
      <div
        style={{
          flex: 1,
          minHeight: 0,
          display: "flex",
          flexDirection: "column",
          justifyContent: vp.portrait ? "flex-end" : undefined,
        }}
      >
        {vp.portrait ? (
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
              gap: "24px 16px",
              alignItems: "end",
            }}
          >
            {columns.map((column, index) => {
              const layers = Math.max(3, Math.round((column.usd / maxUsd) * maxLayers));
              return (
                <div
                  key={column.key}
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    justifyContent: "flex-end",
                    minWidth: 0,
                  }}
                >
                  <div
                    className="hz-fade"
                    style={{
                      marginBottom: 6,
                      fontSize: 22,
                      fontWeight: 700,
                      letterSpacing: "-0.045em",
                      lineHeight: 1.05,
                      fontVariantNumeric: "tabular-nums",
                      color: column.family === null ? "var(--hg-dim)" : "var(--hg-ink)",
                      ...d(340 + index * 90),
                    }}
                  >
                    {format.dollars(column.usd, locale)}
                  </div>
                  <div
                    className="hz-growy"
                    style={{
                      width: "100%",
                      borderBottom: "2px solid rgba(247,243,232,.2)",
                      paddingBottom: 2,
                      ...d(180 + index * 90),
                    }}
                  >
                    <CashStack id={String(index)} layers={layers} muted={column.family === null} />
                  </div>
                  <div
                    className="hz-fade"
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: "0.35em",
                      paddingTop: 8,
                      fontSize: 13,
                      fontWeight: 600,
                      color: "var(--hg-ink)",
                      whiteSpace: "nowrap",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      minWidth: 0,
                      ...d(420 + index * 70),
                    }}
                  >
                    {column.family && column.family !== "other" ? (
                      <span
                        style={{ color: "var(--hg-accent)", display: "inline-flex", flexShrink: 0 }}
                      >
                        <Logo family={column.family} />
                      </span>
                    ) : null}
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
                      {column.label}
                    </span>
                    <span style={{ color: "var(--hg-dim)", fontWeight: 500, flexShrink: 0 }}>
                      {format.percent(column.share, locale)}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <>
            <div
              style={{
                flex: 1,
                minHeight: 0,
                display: "grid",
                gridTemplateColumns: `repeat(${columns.length}, minmax(0, 1fr))`,
                gap: clamp(18, vp.w * 0.026, 36),
                alignItems: "end",
                borderBottom: "2px solid rgba(247,243,232,.2)",
                paddingBottom: 2,
              }}
            >
              {columns.map((column, index) => {
                const layers = Math.max(3, Math.round((column.usd / maxUsd) * maxLayers));
                return (
                  <div
                    key={column.key}
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      alignItems: "flex-start",
                      justifyContent: "flex-end",
                      minWidth: 0,
                    }}
                  >
                    <div
                      className="hz-fade"
                      style={{
                        marginBottom: 10,
                        fontSize: clamp(22, vp.w * 0.024, 38),
                        fontWeight: 700,
                        letterSpacing: "-0.045em",
                        lineHeight: 1.05,
                        fontVariantNumeric: "tabular-nums",
                        color: column.family === null ? "var(--hg-dim)" : "var(--hg-ink)",
                        ...d(340 + index * 90),
                      }}
                    >
                      {format.dollars(column.usd, locale)}
                    </div>
                    <div
                      className="hz-growy"
                      style={{
                        width: "100%",
                        ...d(180 + index * 90),
                      }}
                    >
                      <CashStack
                        id={String(index)}
                        layers={layers}
                        muted={column.family === null}
                      />
                    </div>
                  </div>
                );
              })}
            </div>

            <div
              style={{
                display: "grid",
                gridTemplateColumns: `repeat(${columns.length}, minmax(0, 1fr))`,
                gap: clamp(18, vp.w * 0.026, 36),
                paddingTop: 14,
              }}
            >
              {columns.map((column, index) => (
                <div
                  key={column.key}
                  className="hz-fade"
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: "0.4em",
                    fontSize: clamp(14, vp.w * 0.013, 20),
                    fontWeight: 600,
                    color: "var(--hg-ink)",
                    whiteSpace: "nowrap",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    minWidth: 0,
                    ...d(420 + index * 70),
                  }}
                >
                  {column.family && column.family !== "other" ? (
                    <span
                      style={{ color: "var(--hg-accent)", display: "inline-flex", flexShrink: 0 }}
                    >
                      <Logo family={column.family} />
                    </span>
                  ) : null}
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
                    {column.label}
                  </span>
                  <span style={{ color: "var(--hg-dim)", fontWeight: 500 }}>
                    {format.percent(column.share, locale)}
                  </span>
                </div>
              ))}
            </div>
          </>
        )}
      </div>
    </Slide>
  );
}

/* ───────────────────────── Handoffs ───────────────────────── */

/* ───────────────────────── Machines ───────────────────────── */

const MOST_MACHINES = 4;
/** A machine's size shows its spend, but never so small that its screen cannot be read. */
const LEAST_SCALE = 0.55;
/** The three lines beside a machine on a phone. */
const LEAST_ROW = 62;

export function MachinesSlide({ report, vp }: SlideProps) {
  const locale = useLocale();
  const machines = report.machines!;
  const spend = report.spend!;
  const story = machinesStory(report);
  const { list } = machines;
  const boxRef = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the machines fill the room the sentence leaves, which only the browser knows
  useLayoutEffect(() => {
    const box = boxRef.current!;
    return observeResize(box, () => setRoom(box.clientHeight));
  }, []);
  const fits = vp.portrait && room > 0 ? Math.floor(room / LEAST_ROW) : MOST_MACHINES;
  const most = clamp(1, fits, MOST_MACHINES);
  const shown = list.length > most ? list.slice(0, most - 1) : list;
  const others = list.slice(shown.length);
  const sum = (of: (machine: WrappedMachine) => number) =>
    others.reduce((total, machine) => total + of(machine), 0);
  const rows = [
    ...shown.map((machine) => ({ ...machine, count: 1 })),
    ...(others.length > 0
      ? [
          {
            id: "others",
            label: "",
            kind: "server" as const,
            count: others.length,
            usd: sum(({ usd }) => usd),
            t3Usd: sum(({ t3Usd }) => t3Usd),
            countsOtherTools: others.some(({ countsOtherTools }) => countsOtherTools),
            isComplete: others.every(({ isComplete }) => isComplete),
          },
        ]
      : []),
  ];
  const largest = Math.max(...rows.map(({ usd }) => usd));
  // Area follows spend, so a machine that cost four times as much looks four times as big.
  const scaled = rows.map((row) => ({
    ...row,
    scale: Math.max(LEAST_SCALE, Math.sqrt(row.usd / largest)),
  }));
  const gap = vp.portrait ? 8 : clamp(28, vp.w * 0.05, 90);
  const wide = scaled.reduce((total, { kind, scale }) => total + machineAspect(kind) * scale, 0);
  const alone = list.length === 1;
  // What a machine's name, amount and share take below it. In rows they sit beside it.
  const words = alone ? (vp.portrait ? 110 : 0) : vp.portrait ? 0 : clamp(84, vp.w * 0.075, 124);
  const tallest = vp.portrait
    ? alone
      ? Math.min(room - words, (vp.w - 2 * vp.m) / machineAspect(rows[0]!.kind))
      : Math.min(room / rows.length - gap, (vp.w * 0.42) / 1.62)
    : Math.min(
        room - words,
        vp.h * (alone ? 0.42 : 0.36),
        (vp.w - 2 * vp.m - gap * (rows.length - 1)) / wide,
      );
  const share = machines.t3Usd / machines.usd;

  return (
    <Slide
      vp={vp}
      title={
        story === "share" ? (
          <T>
            All your tools came to{" "}
            <span style={{ whiteSpace: "nowrap" }}>
              <Key>
                <Count to={machines.usd} fmt={(n) => format.dollars(n, locale)} />
              </Key>
              .
            </span>{" "}
            <Key>
              <Var>{format.percent(share, locale)}</Var>
            </Key>{" "}
            was in T3 Code.
          </T>
        ) : story === "atLeast" ? (
          <T>
            Your tools came to at least{" "}
            <Key>
              <Count to={machines.usd} fmt={(n) => format.dollars(n, locale)} />
            </Key>
            .
          </T>
        ) : story === "place" ? (
          <T>
            You outspent{" "}
            <Key>
              <Var>{format.beatPercent(spend.topPercent!, locale)}</Var>
            </Key>{" "}
            of people in T3 Code.
          </T>
        ) : (
          <T>
            <Key>
              <Var>{list[0]!.label}</Var>
            </Key>{" "}
            spent the most.
          </T>
        )
      }
      rank={machines.countsOtherTools ? spend.topPercent : undefined}
      line={
        story === "most" ? (
          <T>
            <b>
              <Var>{format.dollars(list[0]!.usd, locale)}</Var>
            </b>{" "}
            of your <Var>{format.dollars(machines.usd, locale)}</Var> in T3 Code.
          </T>
        ) : (
          <T>
            You spent{" "}
            <b>
              <Var>{format.dollars(spend.recentUsd, locale)}</Var>
            </b>{" "}
            in T3 Code in the last 30 days.
          </T>
        )
      }
    >
      <div
        ref={boxRef}
        style={{
          flex: 1,
          minHeight: 0,
          display: "flex",
          flexDirection: vp.portrait ? "column" : "row",
          alignItems: vp.portrait ? "stretch" : "flex-end",
          justifyContent: vp.portrait ? "space-evenly" : alone ? "flex-start" : "center",
          gap,
        }}
      >
        {scaled.map((machine, index) => {
          const side = vp.portrait ? !alone : alone;
          return (
            <div
              key={machine.id}
              className="hz-fade"
              style={{
                display: "flex",
                flexDirection: side ? "row" : "column",
                alignItems: "center",
                gap: side ? (vp.portrait ? 20 : gap) : 14,
                minWidth: 0,
                ...d(200 + index * 110),
              }}
            >
              <div
                style={{
                  flex: "none",
                  display: "flex",
                  justifyContent: "center",
                  width: vp.portrait && !alone ? vp.w * 0.42 : undefined,
                }}
              >
                <MachineArt
                  kind={machine.kind}
                  lit={machine.t3Usd / machine.usd}
                  height={Math.max(0, tallest) * machine.scale}
                  delay={420 + index * 110}
                />
              </div>
              <div
                style={{
                  minWidth: 0,
                  textAlign: side ? "left" : "center",
                  fontWeight: 600,
                  lineHeight: 1.2,
                  fontSize: clamp(14, vp.w * 0.0125, 19),
                }}
              >
                <div
                  style={{
                    color: "var(--hg-dim)",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                    maxWidth: side ? undefined : clamp(140, vp.w * 0.2, 300),
                  }}
                >
                  {machine.id === "others" ? (
                    <T>
                      <Var>{format.count(machine.count, locale)}</Var> more machines
                    </T>
                  ) : (
                    machine.label
                  )}
                </div>
                <div
                  style={{
                    fontSize: alone ? clamp(40, vp.w * 0.05, 84) : clamp(24, vp.w * 0.026, 42),
                    fontWeight: 700,
                    letterSpacing: "-0.045em",
                    fontVariantNumeric: "tabular-nums",
                  }}
                >
                  {format.dollars(machine.usd, locale)}
                </div>
                {!machines.countsOtherTools ||
                (machine.countsOtherTools && !machine.isComplete) ? null : (
                  <div style={{ color: "var(--hg-accent)" }}>
                    {machine.countsOtherTools ? (
                      <T>
                        <Var>{format.percent(machine.t3Usd / machine.usd, locale)}</Var> in T3 Code
                      </T>
                    ) : (
                      <T>T3 Code only</T>
                    )}
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>
      <div style={{ flex: "none", paddingTop: clamp(12, vp.h * 0.022, 22) }}>
        <Label vp={vp} style={{ whiteSpace: "normal" }}>
          <T>
            At API prices since <Var>{format.longDay(spend.since, locale)}</Var>, not what you paid.
          </T>
          {spend.topPercent === undefined ? null : (
            <>
              {" "}
              <T>The ranking only compares what people spent in T3 Code.</T>
            </>
          )}
        </Label>
      </div>
    </Slide>
  );
}

const LAUNCH_TICKS = [
  [1, "hour"],
  [24, "day"],
  [24 * 7, "week"],
  [24 * 30, "month"],
] as const;

/** Every new model leaves the launch line at once and stops where the person first tried it. */
export function LaunchesSlide({ report, vp }: SlideProps) {
  const gt = useGT();
  const locale = useLocale();
  const [pointed, setPointed] = useState<number | null>(null);
  const { h, portrait } = vp;
  const rows = report
    .launches!.slice(0, h < 620 ? 5 : 8)
    .map((launch) => ({ ...launch, hours: (launch.triedAt - launch.launchedAt) / HOUR_MS }));
  const quickest = rows[0]!;
  const most = Math.max(36, rows.at(-1)!.hours);
  // The first hours and the later weeks both need room, so the axis is logarithmic.
  const place = (hours: number) => Math.log1p(hours) / Math.log1p(most);
  const waited = (hours: number) =>
    hours <= 1
      ? gt`under an hour`
      : hours < 48
        ? format.unit(Math.round(hours), "hour", locale)
        : format.unit(Math.round(hours / 24), "day", locale);
  const name = (
    <Named family={quickest.model.family} color="var(--hg-ink)" long>
      {quickest.model.name}
    </Named>
  );
  const label = { fontSize: labelSize(vp) + (portrait ? 1 : 3) };
  const thick = portrait ? clamp(18, h * 0.031, 34) : clamp(20, h * 0.05, 54);
  const track = portrait ? "100%" : "calc(100% - 9em)";
  return (
    <Slide
      vp={vp}
      title={
        quickest.hours <= 1 ? (
          <T>
            You tried <Var>{name}</Var> <Key>within the hour</Key>.
          </T>
        ) : (
          <T>
            It took you{" "}
            <Key>
              <Var>{waited(quickest.hours)}</Var>
            </Key>{" "}
            to try <Var>{name}</Var>.
          </T>
        )
      }
    >
      <div
        style={{
          flex: 1,
          minHeight: 0,
          display: "flex",
          flexDirection: "column",
          ...label,
        }}
        onPointerLeave={() => setPointed(null)}
      >
        {rows.map(({ model, hours, triedAt }, index) => {
          const end = place(hours);
          const stop = (
            <Label vp={vp} strong style={label}>
              <span className="hz-lit" style={d(SWEEP_DELAY + end * SWEEP)}>
                {pointed === index
                  ? new Intl.DateTimeFormat(locale, {
                      month: "short",
                      day: "numeric",
                      hour: "numeric",
                      minute: "2-digit",
                    }).format(triedAt)
                  : waited(hours)}
              </span>
            </Label>
          );
          return (
            <div
              key={model.name}
              style={{
                flex: 1,
                minHeight: 0,
                maxHeight: portrait ? 86 : 96,
                display: "flex",
                flexDirection: portrait ? "column" : "row",
                justifyContent: portrait ? "center" : undefined,
                alignItems: portrait ? "stretch" : "center",
                gap: portrait ? 5 : 20,
                opacity: pointed === null || pointed === index ? 1 : 0.3,
                transition: "opacity 160ms ease",
              }}
              onPointerEnter={(event) => {
                if (event.pointerType === "mouse") setPointed(index);
              }}
              onClick={() => setPointed(index)}
            >
              <div
                style={{
                  flex: "none",
                  width: portrait ? undefined : modelColumn(vp) * 0.8,
                  display: "flex",
                  justifyContent: "space-between",
                }}
              >
                <Label vp={vp} strong style={label}>
                  {model.name}
                </Label>
                {portrait ? stop : null}
              </div>
              <div style={{ position: "relative", flex: portrait ? "none" : 1, height: thick }}>
                <div style={{ position: "absolute", inset: 0, width: track }}>
                  <div
                    style={{
                      width: `max(${thick}px, ${end * 100}%)`,
                      height: "100%",
                      overflow: "hidden",
                      borderRadius: thick * 0.2,
                    }}
                  >
                    <div
                      className="wr-sweep"
                      style={{
                        height: "100%",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "flex-end",
                        paddingRight: thick * 0.2,
                        boxSizing: "border-box",
                        borderRadius: thick * 0.2,
                        background: index === 0 ? "var(--hg-accent)" : "var(--hg-ink)",
                        color: index === 0 ? "#FFFFFF" : familyColor(model.family, true),
                        animationDuration: `${Math.round(end * SWEEP)}ms`,
                        ...d(SWEEP_DELAY),
                      }}
                    >
                      <Logo
                        family={model.family}
                        style={{ width: thick * 0.6, height: thick * 0.6 }}
                      />
                    </div>
                  </div>
                  {portrait ? null : (
                    <span
                      style={{
                        position: "absolute",
                        left: `calc(max(${thick}px, ${end * 100}%) + 12px)`,
                        top: "50%",
                        transform: "translateY(-50%)",
                      }}
                    >
                      {stop}
                    </span>
                  )}
                </div>
              </div>
            </div>
          );
        })}
      </div>
      <div
        style={{
          position: "relative",
          flex: "none",
          height: "1.3em",
          marginTop: 10,
          marginLeft: portrait ? 0 : modelColumn(vp) * 0.8 + 20,
          fontSize: labelSize(vp),
        }}
      >
        <div style={{ position: "absolute", inset: 0, width: track }}>
          <span style={{ position: "absolute", left: 0 }}>
            <Label vp={vp}>
              <T>Launch</T>
            </Label>
          </span>
          {LAUNCH_TICKS.filter(([hours]) => hours <= most && (hours > 1 || !portrait)).map(
            ([hours, unit]) => (
              <span
                key={unit}
                style={{
                  position: "absolute",
                  left: `${place(hours) * 100}%`,
                  transform: `translateX(${place(hours) > 0.94 ? "-100%" : "-50%"})`,
                }}
              >
                <Label vp={vp}>{format.unit(1, unit, locale)}</Label>
              </span>
            ),
          )}
        </div>
      </div>
    </Slide>
  );
}

const hovers = () => window.matchMedia("(hover: hover)").matches;

interface FlowNode {
  readonly name: string;
  readonly family: WrappedFamily;
  readonly tasks: number;
}

export function HandoffsSlide({ report, vp }: SlideProps) {
  const locale = useLocale();
  const gt = useGT();
  const pairs = report.handoffs!;
  const [most] = pairs;
  const [pointed, setPointed] = useState<string | null>(null);
  // The line leaves while a band is pointed at. Its number counts up only the first time.
  const [counted, setCounted] = useState(false);
  const point = (next: string | null) => {
    setPointed(next);
    setCounted(true);
  };
  const [from, to] = [format.nickname(most!.from.name), format.nickname(most!.to.name)];
  const [giver, taker] = from === to ? [most!.from.name, most!.to.name] : [from, to];

  const takerName = (
    <Named family={most!.to.family} color="inherit" long>
      {taker}
    </Named>
  );

  const nodes = (side: "from" | "to"): ReadonlyArray<FlowNode> => {
    const byName = new Map<string, FlowNode>();
    for (const pair of pairs) {
      const { name, family } = pair[side];
      byName.set(name, { name, family, tasks: (byName.get(name)?.tasks ?? 0) + pair.tasks });
    }
    // The busiest pair goes on top of both sides, so its band runs straight across.
    const first = most![side].name;
    return [...byName.values()].sort(
      (a, b) => Number(b.name === first) - Number(a.name === first) || b.tasks - a.tasks,
    );
  };
  // Both sides are drawn 1000 tall. A small model still needs room for its name.
  const place = (list: ReadonlyArray<FlowNode>) => {
    const total = list.reduce((sum, node) => sum + node.tasks, 0);
    const gap = 26;
    const least = vp.portrait ? 62 : 74;
    const raw = list.map((node) => Math.max(least, (node.tasks / total) * 1000));
    const scale = (1000 - gap * (list.length - 1)) / raw.reduce((sum, height) => sum + height, 0);
    let y = 0;
    return new Map(
      list.map((node, index) => {
        const height = raw[index]! * scale;
        const entry = { ...node, y, height, used: 0 };
        y += height + gap;
        return [node.name, entry] as const;
      }),
    );
  };
  const left = place(nodes("from"));
  const right = place(nodes("to"));
  const ribbons = pairs.map((pair, index) => {
    const a = left.get(pair.from.name)!;
    const b = right.get(pair.to.name)!;
    const [ah, bh] = [(pair.tasks / a.tasks) * a.height, (pair.tasks / b.tasks) * b.height];
    const [ay, by] = [a.y + a.used, b.y + b.used];
    a.used += ah;
    b.used += bh;
    return {
      key: `${pair.from.name}>${pair.to.name}`,
      path: `M0,${ay} C500,${ay} 500,${by} 1000,${by} V${by + bh} C500,${by + bh} 500,${ay + ah} 0,${ay + ah} Z`,
      pair,
      main: index === 0,
      color: familyColor(pair.from.family, true),
    };
  });
  const shown = ribbons.find(({ key }) => key === pointed);
  const topLit = shown === undefined || shown.main;
  const spoken = (name: string) => (vp.portrait ? format.nickname(name) : name);
  const names = (side: typeof left, align: "left" | "right") =>
    [...side.values()].map((node, index) => (
      <div
        key={node.name}
        className="hz-lit"
        style={{
          position: "absolute",
          pointerEvents: "none",
          ...(node.height < 110
            ? { top: `${(node.y + node.height / 2) / 10}%`, transform: "translateY(-50%)" }
            : { top: `calc(${node.y / 10}% + ${vp.portrait ? 7 : 11}px)` }),
          [align]: vp.portrait ? 10 : 18,
          display: "flex",
          flexDirection: vp.portrait ? "column" : "row",
          alignItems: vp.portrait ? (align === "left" ? "flex-start" : "flex-end") : "baseline",
          gap: vp.portrait ? 0 : 10,
          ...d(520 + index * 60),
        }}
      >
        <Label
          vp={vp}
          strong
          style={{
            ...WITH_LOGO,
            fontSize: vp.portrait ? 13.5 : labelSize(vp) + 5,
            fontWeight: 700,
            letterSpacing: "-0.03em",
            ...(index === 0 && topLit ? { color: "#14161D" } : {}),
            transition: "color 180ms ease",
          }}
        >
          <Logo family={node.family} style={{ alignSelf: "center" }} />
          {node.name}
        </Label>
        {vp.portrait ? null : (
          <Label
            vp={vp}
            style={index === 0 && topLit ? { color: "rgba(20,22,29,.72)" } : undefined}
          >
            {format.count(node.tasks, locale)}
          </Label>
        )}
      </div>
    ));
  return (
    <Slide
      vp={vp}
      title={
        <T>
          <Var>{takerName}</Var> works for{" "}
          <Var>
            <Named family={most!.from.family} dark long>
              {giver}
            </Named>
          </Var>
          .
        </T>
      }
      line={
        shown ? (
          <T>
            <Var>{spoken(shown.pair.from.name)}</Var> gave <Var>{spoken(shown.pair.to.name)}</Var>{" "}
            <b>
              <Num>{shown.pair.tasks}</Num>
            </b>{" "}
            <Plural n={shown.pair.tasks} one="task">
              tasks
            </Plural>
            .
          </T>
        ) : (
          <T>
            <Var>{giver}</Var> gave it{" "}
            <b>
              <Var>
                {counted ? format.count(most!.tasks, locale) : <Total value={most!.tasks} />}
              </Var>
            </b>{" "}
            tasks.
          </T>
        )
      }
    >
      <div
        role="img"
        aria-label={[
          gt`Tasks each model handed to another`,
          ...pairs.map(
            (pair) => `${pair.from.name} → ${pair.to.name}: ${format.count(pair.tasks, locale)}`,
          ),
        ].join(", ")}
        style={{
          position: "relative",
          flex: 1,
          minHeight: 0,
          overflow: "hidden",
          borderRadius: vp.portrait ? 8 : 12,
        }}
      >
        <svg
          viewBox="0 0 1000 1000"
          preserveAspectRatio="none"
          className="wr-reveal"
          style={{ position: "absolute", inset: 0, width: "100%", height: "100%", ...d(180) }}
        >
          {ribbons.map((ribbon) => (
            <path
              key={ribbon.key}
              d={ribbon.path}
              fill={ribbon.color}
              fillOpacity={shown ? (shown.key === ribbon.key ? 1 : 0.14) : ribbon.main ? 1 : 0.34}
              style={{ transition: "fill-opacity 180ms ease", cursor: "pointer" }}
              onPointerEnter={(event) => {
                if (event.pointerType === "mouse") point(ribbon.key);
              }}
              onPointerLeave={(event) => {
                if (event.pointerType === "mouse") point(null);
              }}
              onClick={() => point(pointed === ribbon.key && !hovers() ? null : ribbon.key)}
            />
          ))}
        </svg>
        {names(left, "left")}
        {names(right, "right")}
      </div>
    </Slide>
  );
}

/* ───────────────────────── Hours ───────────────────────── */

const SUNSET = [
  ["0%", "#4C1D95"],
  ["25%", "#6D28D9"],
  ["45%", "#BE123C"],
  ["62%", "#EA580C"],
  ["76%", "#FBBF24"],
  ["88%", "#EA580C"],
  ["100%", "#4C1D95"],
] as const;

export function HoursSlide({ report, vp }: SlideProps) {
  const locale = useLocale();
  const { prompts, busiest, quiet } = report.hours!;
  const most = Math.max(...prompts);
  const hour = (at: number) => formatHourLabel(at % 24, locale);
  const x = (at: number) => (at / 24) * 1000;
  const points = [
    [0, prompts[23]!] as const,
    ...prompts.map((value, at) => [at + 0.5, value] as const),
    [24, prompts[0]!] as const,
  ].map(([at, value]) => [x(at), 1000 - Math.max(6, (value / most) * 830)] as const);
  const curve = smoothPath(points);
  // A stretch over midnight is drawn at both ends.
  const bands = quiet
    ? quiet.from + quiet.length > 24
      ? [
          [quiet.from, 24],
          [0, quiet.from + quiet.length - 24],
        ]
      : [[quiet.from, quiet.from + quiet.length]]
    : [];
  return (
    <Slide
      vp={vp}
      bleed
      title={
        quiet ? (
          <T>
            You barely prompt from{" "}
            <Key>
              <Var>{hour(quiet.from)}</Var> to <Var>{hour(quiet.from + quiet.length)}</Var>
            </Key>
            .
          </T>
        ) : (
          <T>
            <Key>
              <Var>{hour(busiest)}</Var>
            </Key>{" "}
            is your hour.
          </T>
        )
      }
      line={
        quiet ? (
          <T>
            You’re busiest at{" "}
            <b>
              <Var>{hour(busiest)}</Var>
            </b>
            .
          </T>
        ) : prompts.every((count) => count > 0) ? (
          <T>There’s no time of day you don’t prompt.</T>
        ) : null
      }
    >
      <div
        style={{
          position: "relative",
          flex: 1,
          minHeight: 0,
          borderBottom: "4px solid var(--hg-ink)",
        }}
      >
        {bands.map(([start, end]) => (
          <div
            key={start}
            className="hz-fade"
            style={{
              position: "absolute",
              top: 0,
              bottom: 0,
              left: `${(start! / 24) * 100}%`,
              width: `${((end! - start!) / 24) * 100}%`,
              background: "rgba(194,65,12,.1)",
              ...d(520),
            }}
          />
        ))}
        <svg
          viewBox="0 0 1000 1000"
          preserveAspectRatio="none"
          aria-hidden="true"
          className="hz-growy"
          style={{ position: "absolute", inset: 0, width: "100%", height: "100%", ...d(180) }}
        >
          <defs>
            <linearGradient id="wrapped-day" x1="0" x2="1" y1="0" y2="0">
              {SUNSET.map(([offset, color]) => (
                <stop key={offset} offset={offset} stopColor={color} />
              ))}
            </linearGradient>
          </defs>
          <path d={`${curve} V1000 H0 Z`} fill="url(#wrapped-day)" />
        </svg>
        <div
          className="hz-fade"
          style={{
            position: "absolute",
            top: 0,
            bottom: 0,
            left: `${((busiest + 0.5) / 24) * 100}%`,
            ...d(760),
          }}
        >
          <span
            style={{
              position: "absolute",
              top: 0,
              left: "50%",
              transform: `translateX(${busiest > 20 ? "-100%" : busiest < 3 ? "0" : "-50%"})`,
            }}
          >
            <Label
              vp={vp}
              strong
              style={{
                fontSize: vp.portrait ? 18 : clamp(20, vp.w * 0.019, 32),
                fontWeight: 700,
                lineHeight: 1,
                letterSpacing: "-0.04em",
              }}
            >
              {hour(busiest)}
            </Label>
          </span>
          <span
            style={{
              position: "absolute",
              top: vp.portrait ? 24 : 34,
              bottom: 0,
              left: -1.5,
              width: 3,
              background: "var(--hg-ink)",
            }}
          />
        </div>
      </div>
      <div style={{ position: "relative", height: 28, flex: "none" }}>
        {(vp.portrait ? [6, 12, 18] : [3, 6, 9, 12, 15, 18, 21]).map((at) => (
          <span
            key={at}
            style={{
              position: "absolute",
              top: 10,
              left: `${(at / 24) * 100}%`,
              transform: "translateX(-50%)",
            }}
          >
            <Label vp={vp}>{hour(at)}</Label>
          </span>
        ))}
      </div>
    </Slide>
  );
}

/* ───────────────────────── Trends ───────────────────────── */

/** A day's prompts as a stack of blocks, one stack per period. They drop in one by one. */
function PromptStacks({
  trend,
  report,
  vp,
  marked,
}: {
  readonly trend: WrappedTrend;
  readonly report: WrappedReport;
  readonly vp: Vp;
  readonly marked: ReadonlySet<number>;
}) {
  const locale = useLocale();
  const most = Math.max(1, Math.round(trend.bars[trend.peak]!.value!));
  // Thinner blocks than this read as a solid bar, so a block stands for more prompts.
  const room = Math.max(8, Math.floor((vp.h * 0.42) / (vp.portrait ? 8 : 8.4)));
  const each = [1, 2, 5, 10, 20, 50, 100].find((size) => most / size <= room) ?? 200;
  const rows = Math.max(1, Math.ceil(most / each));
  const last = Math.max(1, trend.bars.length - 1);
  return (
    <>
      <div
        style={{
          flex: 1,
          minHeight: 0,
          display: "flex",
          gap: vp.portrait ? 5 : clamp(6, vp.w * 0.008, 14),
          paddingTop: vp.portrait ? 28 : 42,
        }}
      >
        {trend.bars.map(({ start, value }, column) => {
          const prompts = value === null ? 0 : Math.max(1, Math.round(value));
          const blocks = Math.ceil(prompts / each);
          const strong = marked.has(column);
          const landed = 180 + column * 85 + blocks * 16;
          return (
            <div key={start} style={{ position: "relative", flex: 1, minWidth: 0 }}>
              {Array.from({ length: blocks }, (_, row) => (
                <span
                  key={row}
                  className="wr-block"
                  style={{
                    position: "absolute",
                    left: 0,
                    right: 0,
                    bottom: `${(row / rows) * 100}%`,
                    height: `calc(${100 / rows}% - ${rows > 24 ? 2.5 : 4}px)`,
                    borderRadius: vp.portrait ? 2.5 : 4,
                    background: strong
                      ? "var(--hg-accent)"
                      : `color-mix(in srgb,var(--hg-ink) ${Math.round(26 + (column / last) * 34)}%,var(--hg-bg))`,
                    ...d(180 + column * 85 + row * 16),
                  }}
                />
              ))}
              {value !== null && (strong || !vp.portrait) ? (
                <span
                  className="hz-fade"
                  style={{
                    position: "absolute",
                    left: "-50%",
                    right: "-50%",
                    bottom: `calc(${(blocks / rows) * 100}% + 6px)`,
                    textAlign: "center",
                    lineHeight: 1,
                    ...d(landed + 180),
                  }}
                >
                  <Label
                    vp={vp}
                    strong={strong}
                    style={
                      strong
                        ? {
                            fontSize: vp.portrait ? 20 : clamp(22, vp.w * 0.022, 38),
                            fontWeight: 700,
                            letterSpacing: "-0.045em",
                          }
                        : undefined
                    }
                  >
                    {format.count(prompts, locale)}
                  </Label>
                </span>
              ) : null}
            </div>
          );
        })}
      </div>
      <Axis
        vp={vp}
        labels={trend.bars.map(({ start }) => barLabel(start, report, locale))}
        strong={marked}
      />
      <div className="hz-fade" style={{ marginTop: 8, ...d(1300) }}>
        <Label vp={vp} style={{ whiteSpace: "normal" }}>
          {each === 1 ? (
            <T>Each block is one prompt on an average day.</T>
          ) : (
            <T>
              Each block is <Num>{each}</Num> prompts on an average day.
            </T>
          )}
        </Label>
      </div>
    </>
  );
}

export function PromptsPerDaySlide({ report, vp }: SlideProps) {
  const locale = useLocale();
  const trend = report.promptsPerDay!;
  const value = (index: number) => Math.max(1, Math.round(trend.bars[index]!.value!));
  const { changedFrom, latest, peak } = trend;
  return (
    <Slide
      vp={vp}
      title={
        changedFrom === null ? (
          <T>
            At your peak you sent{" "}
            <Key>
              <Num>{value(peak)}</Num> prompts
            </Key>{" "}
            a day.
          </T>
        ) : (
          <T>
            You went from{" "}
            <Key>
              <Num>{value(changedFrom)}</Num> to{" "}
              <Var>
                <Count
                  to={value(latest)}
                  ms={320}
                  dur={1100}
                  fmt={(shown) => format.count(Math.round(shown), locale)}
                />
              </Var>
            </Key>{" "}
            prompts a day.
          </T>
        )
      }
      line={
        changedFrom === null ? (
          <T>
            That was{" "}
            <b>
              <Var>{periodName(trend.bars[peak]!.start, report, locale)}</Var>
            </b>
            .
          </T>
        ) : (
          <T>
            <Var>{periodName(trend.bars[changedFrom]!.start, report, locale)}</Var> to{" "}
            <Var>{periodName(trend.bars[latest]!.start, report, locale)}</Var>.
          </T>
        )
      }
    >
      <PromptStacks
        trend={trend}
        report={report}
        vp={vp}
        marked={new Set(changedFrom === null ? [peak] : [changedFrom, latest])}
      />
    </Slide>
  );
}

const periodName = (start: string, report: WrappedReport, locale: string) =>
  report.unit === "month" ? format.longMonth(start, locale) : format.longDay(start, locale);

/* ───────────────────────── Ranking ───────────────────────── */

/** The rarest place without a slide yet: the very rarest is the title's, and agents have theirs. */
const bestRanking = (report: WrappedReport) =>
  report.rankings.slice(1).find(({ stat }) => stat !== "agentsAtOnce");

export function RankingSlide({ report, vp }: SlideProps) {
  const locale = useLocale();
  const gt = useGT();
  const best = bestRanking(report)!;
  const share = (value: number) => format.percent(value, locale);
  const number = (value: number) => format.count(Math.round(value), locale);
  const mine = Math.max(1, Math.round(best.topPercent));
  const texts: Record<typeof best.stat, { title: ReactNode; typical: string }> = {
    agentsAtOnce: { title: null, typical: number(best.typical) },
    tasksHandedOff: {
      title: (
        <T>
          Your agents handed off{" "}
          <Key>
            <Var>
              <Total value={best.value} />
            </Var>{" "}
            tasks
          </Key>
          .
        </T>
      ),
      typical: number(best.typical),
    },
    agentMinutesPerPrompt: {
      title: (
        <T>
          One prompt gets you{" "}
          <Key>
            <Var>
              <Total value={best.value} />
            </Var>{" "}
            minutes
          </Key>{" "}
          of agent work.
        </T>
      ),
      typical: number(best.typical),
    },
    busiestDay: {
      title: (
        <T>
          You sent{" "}
          <Key>
            <Var>
              <Total value={best.value} />
            </Var>{" "}
            prompts
          </Key>{" "}
          in one day.
        </T>
      ),
      typical: number(best.typical),
    },
    nightPrompts: {
      title: (
        <T>
          <Key>
            <Var>{share(best.value)}</Var>
          </Key>{" "}
          of your prompts come after midnight.
        </T>
      ),
      typical: share(best.typical),
    },
    earlyPrompts: {
      title: (
        <T>
          <Key>
            <Var>{share(best.value)}</Var>
          </Key>{" "}
          of your prompts come between 5 and 9 AM.
        </T>
      ),
      typical: share(best.typical),
    },
    weekendPrompts: {
      title: (
        <T>
          <Key>
            <Var>{share(best.value)}</Var>
          </Key>{" "}
          of your prompts come on weekends.
        </T>
      ),
      typical: share(best.typical),
    },
    phonePrompts: {
      title: (
        <T>
          <Key>
            <Var>{share(best.value)}</Var>
          </Key>{" "}
          of your prompts come from your phone.
        </T>
      ),
      typical: share(best.typical),
    },
  };
  const { title, typical } = texts[best.stat];
  const columns = vp.portrait ? 10 : 20;
  const width = columns * 10 - 2;
  // In dot widths: a dot is about half as wide on a phone.
  const youSize = vp.portrait ? 5 : 3.6;
  return (
    <Slide
      vp={vp}
      title={title}
      rank={best.topPercent}
      countdown
      line={
        <T>
          Typical is{" "}
          <b>
            <Var>{typical}</Var>
          </b>
          .
        </T>
      }
    >
      <svg
        role="img"
        aria-label={gt`Each dot is 1% of people. The bright ones are your group.`}
        viewBox={`0 0 ${width} ${1000 / columns + youSize + 1}`}
        preserveAspectRatio="xMinYMid meet"
        style={{ flex: 1, minHeight: 0, width: "100%" }}
      >
        <text
          className="hz-lit"
          x={(mine * 10 - 2) / 2}
          y={youSize * 0.75}
          textAnchor={mine < 2 ? "start" : "middle"}
          dx={mine < 2 ? -4 : 0}
          fontSize={youSize}
          fontWeight={700}
          fill="var(--hg-accent)"
          style={d(OUT_DELAY + OUT_DURATION)}
        >
          {gt`You`}
        </text>
        {Array.from({ length: 100 }, (_, index) => {
          const own = index < mine;
          // The count falls fast, then slows down. A dot goes out when the count passes it.
          const passed = (99 - index) / (100 - mine);
          const out = OUT_DELAY + OUT_DURATION * (1 - (1 - Math.min(passed, 0.9999)) ** 0.25);
          return (
            <g key={index} className={own ? "wr-win" : "wr-out"} style={own ? undefined : d(out)}>
              <circle
                className="hz-lit"
                cx={(index % columns) * 10 + 4}
                cy={Math.floor(index / columns) * 10 + 4 + youSize + 0.6}
                r={4}
                style={d(60 + (index % columns) * 14)}
              />
            </g>
          );
        })}
      </svg>
      <div style={{ display: "flex", justifyContent: "space-between", marginTop: 12, gap: 16 }}>
        <Label vp={vp}>
          <T>Everyone in T3 Code</T>
        </Label>
        <ComparedDays report={report} vp={vp} />
      </div>
    </Slide>
  );
}

function ComparedDays({ report, vp }: Pick<SlideProps, "report" | "vp">) {
  const locale = useLocale();
  return (
    <Label vp={vp}>
      <T>
        <Var>{format.shortDay(report.comparedFrom, locale)}</Var> to{" "}
        <Var>{format.shortDay(report.comparedTo, locale)}</Var>
      </T>
    </Label>
  );
}

/* ───────────────────────── Agents at once ───────────────────────── */

/** The minutes up to the peak play out: agents start one by one until all of them run. */
export function AgentsSlide({ report, vp }: SlideProps) {
  const locale = useLocale();
  const { at, spans } = report.peak!;
  const place = report.rankings.find(({ stat }) => stat === "agentsAtOnce");
  const [pointed, setPointed] = useState<number | null>(null);
  // The window holds most runs whole; a long one runs off its edge.
  const reach = (read: (span: (typeof spans)[number]) => number) => {
    const sorted = spans.map(read).sort((a, b) => a - b);
    return clamp(HOUR_MS / 12, sorted[Math.floor(sorted.length * 0.85)]! * 1.08, 3 * HOUR_MS);
  };
  const before = reach((span) => at - span.startedAt);
  const after = reach((span) => span.endedAt - at);
  const now = vp.portrait ? 60 : 64;
  const startOf = (time: number) => clamp(0, 1 - (at - time) / before, 1);
  const most = Math.max(4, Math.floor((vp.h * 0.5) / (vp.portrait ? 12 : 13)));
  const lanes = spans.slice(0, most);
  const clock = (time: number) =>
    new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }).format(time);
  const run = pointed === null ? undefined : lanes[pointed];
  return (
    <Slide
      vp={vp}
      rank={place?.topPercent}
      title={
        <T>
          You had{" "}
          <Key>
            <Var>
              <Passed
                marks={spans.map((span) => startOf(span.startedAt))}
                delay={SWEEP_DELAY}
                duration={RISE}
                zeros
              />
            </Var>{" "}
            agents
          </Key>{" "}
          running at once.
        </T>
      }
      line={
        place ? (
          <T>
            Typical is{" "}
            <b>
              <Num>{place.typical}</Num>
            </b>
            .
          </T>
        ) : undefined
      }
    >
      <div
        style={{
          position: "relative",
          flex: 1,
          minHeight: 0,
          display: "flex",
          flexDirection: "column",
          justifyContent: "center",
          paddingTop: vp.portrait ? 30 : 38,
        }}
        onPointerLeave={() => setPointed(null)}
      >
        {lanes.map((span, index) => {
          const start = startOf(span.startedAt);
          const left = start * now;
          const right = now + clamp(0, (span.endedAt - at) / after, 1) * (100 - now);
          const thin = {
            position: "absolute",
            top: "18%",
            bottom: "18%",
          } as const;
          return (
            <div
              key={`${span.startedAt}-${span.endedAt}-${String(index)}`}
              style={{
                position: "relative",
                flex: 1,
                minHeight: 0,
                maxHeight: vp.portrait ? 104 : 96,
                opacity: pointed === null || pointed === index ? 1 : 0.28,
                transition: "opacity 160ms ease",
              }}
              onPointerEnter={(event) => {
                if (event.pointerType === "mouse") setPointed(index);
              }}
              onClick={() => setPointed(index)}
            >
              <span
                className="wr-run"
                style={{
                  ...thin,
                  left: `${left}%`,
                  width: `max(6px, ${now - left}%)`,
                  borderRadius: "999px 0 0 999px",
                  background: "linear-gradient(90deg, #7DE3FF, #FFFFFF 85%)",
                  animationDuration: `${Math.max(120, Math.round((1 - start) * RISE))}ms`,
                  ...d(SWEEP_DELAY + Math.round(start * RISE)),
                }}
              />
              <span
                className="wr-run"
                style={{
                  ...thin,
                  left: `${now}%`,
                  width: `max(4px, ${right - now}%)`,
                  borderRadius: "0 999px 999px 0",
                  background: "rgba(255,255,255,.3)",
                  animationDuration: "700ms",
                  ...d(SWEEP_DELAY + RISE + 260),
                }}
              />
            </div>
          );
        })}
        <div
          aria-hidden="true"
          className="wr-sweep"
          style={{
            position: "absolute",
            top: vp.portrait ? 26 : 32,
            bottom: 0,
            left: 0,
            width: `${now}%`,
            borderRight: "3px solid #FFFFFF",
            pointerEvents: "none",
            animationDuration: `${RISE}ms`,
            ...d(SWEEP_DELAY),
          }}
        />
        <span
          className="hz-fade"
          style={{
            position: "absolute",
            top: 0,
            left: 0,
            width: `${now}%`,
            display: "flex",
            justifyContent: "flex-end",
            pointerEvents: "none",
            ...d(SWEEP_DELAY + RISE),
          }}
        >
          <Label
            vp={vp}
            strong
            style={{
              fontSize: vp.portrait ? 18 : clamp(20, vp.w * 0.019, 32),
              fontWeight: 700,
              lineHeight: 1,
              letterSpacing: "-0.04em",
            }}
          >
            {clock(at)}
          </Label>
        </span>
      </div>
      <div style={{ display: "flex", justifyContent: "space-between", marginTop: 14, gap: 16 }}>
        <Label vp={vp} strong>
          {run ? (
            <T>
              <Var>{clock(run.startedAt)}</Var> to <Var>{clock(run.endedAt)}</Var>,{" "}
              <Num>{Math.max(1, Math.round((run.endedAt - run.startedAt) / 60_000))}</Num> min
            </T>
          ) : (
            new Intl.DateTimeFormat(locale, { month: "long", day: "numeric" }).format(at)
          )}
        </Label>
        {place ? <ComparedDays report={report} vp={vp} /> : null}
      </div>
    </Slide>
  );
}

const RISE = 2200;

/* ───────────────────────── While you were away ───────────────────────── */

const AWAY_TIME = 2600;

type Run = NonNullable<WrappedReport["away"]>["spans"][number];

/** Every run in a lane that is free when it starts: its thread's last one, or else the first. */
function lanesOf(spans: ReadonlyArray<Run>): ReadonlyArray<ReadonlyArray<Run>> {
  const lanes: Run[][] = [];
  for (const span of spans) {
    const free = lanes.filter((lane) => lane.at(-1)!.endedAt <= span.startedAt);
    const lane = free.find((entry) => entry.at(-1)!.threadId === span.threadId) ?? free[0];
    if (lane) lane.push(span);
    else lanes.push([span]);
  }
  return lanes;
}

const THREAD_COLORS = ["#06281D", "#0B6B4B", "#12A572", "#57D3A0"] as const;

/** The break in which agents worked the most. A pointer reads any moment of it. */
export function AwaySlide({ report, vp, threadTitle }: SlideProps) {
  const locale = useLocale();
  const [pointed, setPointed] = useState<number | null>(null);
  const [thread, setThread] = useState<string | undefined>();
  const { startedAt, endedAt, agentHours, spans } = report.away!;
  const threads = Array.from(new Set(spans.map(({ threadId }) => threadId)));
  const lanes = lanesOf(spans);
  const length = endedAt - startedAt;
  const place = (time: number) => ((time - startedAt) / length) * 100;
  const when = (time: number) => (AWAY_TIME * (time - startedAt)) / length;
  const clock = (time: number) =>
    new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }).format(time);
  const runs = (span: Run, time: number) => span.startedAt <= time && span.endedAt > time;
  const read = (event: { clientX: number; target: EventTarget; currentTarget: Element }) => {
    const box = event.currentTarget.getBoundingClientRect();
    const share = clamp(0, (event.clientX - box.left) / box.width, 0.9999);
    setThread(event.target instanceof HTMLElement ? event.target.dataset.thread : undefined);
    // Steps of a two-hundredth keep a moving pointer from drawing the same picture again.
    setPointed(startedAt + (Math.floor(share * 200) / 200) * length);
  };
  const title = pointed === null || thread === undefined ? undefined : threadTitle(thread);
  const half = vp.portrait ? 84 : title === undefined ? 130 : 220;
  const count = pointed === null ? 0 : spans.filter((span) => runs(span, pointed)).length;
  const time = { fontSize: vp.portrait ? 16 : clamp(17, vp.w * 0.016, 26), fontWeight: 700 };
  const hours = (value: number) => (
    <Num options={{ maximumFractionDigits: value < 10 ? 1 : 0 }}>{value}</Num>
  );
  return (
    <Slide
      vp={vp}
      title={
        <T>
          Your agents did{" "}
          <Key>
            <Var>{hours(agentHours)}</Var> hours
          </Key>{" "}
          of work without you.
        </T>
      }
      line={
        <T>
          You sent no prompts for <Var>{hours(Math.round(length / HOUR_MS))}</Var> hours. Up to{" "}
          <Num>{lanes.length}</Num> agents kept working.
        </T>
      }
    >
      <div
        style={{
          position: "relative",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          marginBottom: 12,
        }}
      >
        <Label vp={vp} strong style={{ ...time, opacity: pointed === null ? 1 : 0.4 }}>
          {clock(startedAt)}
        </Label>
        <Label vp={vp} strong style={{ ...time, opacity: pointed === null ? 1 : 0.4 }}>
          {clock(endedAt)}
        </Label>
        {pointed === null ? null : (
          <Label
            vp={vp}
            strong
            style={{
              ...time,
              position: "absolute",
              left: `clamp(${half}px, ${place(pointed)}%, calc(100% - ${half}px))`,
              maxWidth: half * 2,
              boxSizing: "border-box",
              overflow: "hidden",
              textOverflow: "ellipsis",
              padding: "0.24em 0.6em",
              borderRadius: 999,
              background: "var(--hg-ink)",
              color: "var(--hg-bg)",
              transform: "translateX(-50%)",
              fontVariantNumeric: "tabular-nums",
              pointerEvents: "none",
            }}
          >
            {title ?? (
              <T>
                <Var>{clock(pointed)}</Var>,{" "}
                <Plural
                  n={count}
                  one={
                    <>
                      <Num>{count}</Num> agent
                    </>
                  }
                >
                  <Num>{count}</Num> agents
                </Plural>
              </T>
            )}
          </Label>
        )}
      </div>
      <div
        style={{
          position: "relative",
          flex: 1,
          minHeight: 0,
          display: "flex",
          flexDirection: "column",
        }}
        onPointerMove={(event) => {
          if (event.pointerType === "mouse") read(event);
        }}
        onPointerLeave={() => setPointed(null)}
        onClick={read}
      >
        {lanes.map((lane) => (
          <div
            key={`${lane[0]!.startedAt} ${lane[0]!.threadId}`}
            style={{ position: "relative", flex: 1, minHeight: 0, maxHeight: 84 }}
          >
            {lane.map((span) => (
              <span
                key={span.startedAt}
                data-thread={span.threadId}
                className="wr-run"
                style={{
                  position: "absolute",
                  top: "9%",
                  bottom: "9%",
                  left: `${place(span.startedAt)}%`,
                  width: `max(3px, calc(${place(span.endedAt) - place(span.startedAt)}% - 2px))`,
                  borderRadius: 4,
                  background: THREAD_COLORS[threads.indexOf(span.threadId) % THREAD_COLORS.length],
                  opacity:
                    pointed === null ||
                    (title === undefined ? runs(span, pointed) : span.threadId === thread)
                      ? 1
                      : 0.22,
                  transition: "opacity 140ms ease-out",
                  animationDuration: `${Math.max(90, Math.round(when(span.endedAt) - when(span.startedAt)))}ms`,
                  ...d(SWEEP_DELAY + Math.round(when(span.startedAt))),
                }}
              />
            ))}
          </div>
        ))}
        {pointed === null ? null : (
          <div
            aria-hidden="true"
            style={{
              position: "absolute",
              top: -6,
              bottom: 0,
              left: `${place(pointed)}%`,
              width: 2,
              background: "var(--hg-ink)",
              pointerEvents: "none",
            }}
          />
        )}
      </div>
      <div style={{ marginTop: 14 }}>
        <Label vp={vp}>
          {new Intl.DateTimeFormat(locale, { month: "long", day: "numeric" }).format(startedAt)}
        </Label>
      </div>
    </Slide>
  );
}

/* ───────────────────────── Longest thread ───────────────────────── */

const THREAD_START = 300;
const THREAD_TIME = 2300;

/** The thread itself, a block for every prompt, folded until it fits. A new day changes color. */
export function LongestThreadSlide({ report, vp, threadTitle }: SlideProps) {
  const gt = useGT();
  const locale = useLocale();
  const { threadId, prompts, days } = report.longestThread!;
  const boxRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const startRef = useRef<number | null>(null);
  const [thread, setThread] = useState<Thread | null>(null);
  const [pointed, setPointed] = useState<ReturnType<typeof blockAt>>(null);
  const day = pointed?.day ?? null;
  const words = gt`Settle me.`;
  const { portrait } = vp;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the thread fills the room the sentence leaves, which only the browser knows
  useLayoutEffect(() => {
    const box = boxRef.current!;
    const wordsAt = (size: number) => measure(words, size, 700, -0.045);
    return observeResize(box, () => {
      if (box.clientWidth === 0 || box.clientHeight === 0) return;
      setPointed(null);
      setThread(layThread({ threadId, prompts, days }, box.clientWidth, box.clientHeight, wordsAt));
    });
  }, [threadId, prompts, days, words]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- paints the canvas on every frame while the thread grows, then once for each day pointed at
  useEffect(() => {
    const context = canvasRef.current?.getContext("2d");
    if (!context || !thread) return;
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    context.canvas.width = Math.round(thread.w * ratio);
    context.canvas.height = Math.round(thread.h * ratio);
    let frame = 0;
    const tick = (now: number) => {
      startRef.current = startRef.current ?? now;
      const t = prefersReducedMotion()
        ? 1
        : clamp(0, (now - startRef.current - THREAD_START) / THREAD_TIME, 1);
      paintThread(context, thread, ratio, easeInOut(t) * thread.length, day);
      if (t < 1) frame = requestAnimationFrame(tick);
    };
    tick(performance.now());
    return () => cancelAnimationFrame(frame);
  }, [thread, day]);

  const read = (event: { clientX: number; clientY: number; currentTarget: Element }) => {
    if (!thread || performance.now() - (startRef.current ?? Infinity) < THREAD_START + THREAD_TIME)
      return;
    const box = event.currentTarget.getBoundingClientRect();
    setPointed(blockAt(thread, event.clientX - box.left, event.clientY - box.top));
  };
  const title = pointed ? threadTitle(threadId) : undefined;
  const sent = pointed ? days[pointed.day]! : null;
  // The first rows have the sentence right above them.
  const above = pointed !== null && thread !== null && pointed.y - thread.thick / 2 > 110;
  const date = sent ? format.shortDay(sent.day, locale) : "";
  return (
    <Slide
      vp={vp}
      title={
        <T>
          <span style={{ display: "inline-block" }}>One thread.</span>{" "}
          <span style={{ display: "inline-block" }}>
            <Key>
              <Var>
                <Count
                  to={prompts}
                  ms={THREAD_START}
                  dur={THREAD_TIME}
                  ease={easeInOut}
                  fmt={(value) => format.count(Math.max(1, Math.round(value)), locale)}
                />
              </Var>{" "}
              prompts
            </Key>
            .
          </span>
        </T>
      }
    >
      <div
        ref={boxRef}
        style={{ position: "relative", flex: 1, minHeight: 0 }}
        onPointerMove={(event) => {
          if (event.pointerType === "mouse") read(event);
        }}
        onPointerLeave={() => setPointed(null)}
        onClick={read}
      >
        <canvas
          ref={canvasRef}
          aria-hidden="true"
          style={{ position: "absolute", inset: 0, width: "100%", height: "100%" }}
        />
        {thread ? (
          <span
            className="hz-lit"
            style={{
              position: "absolute",
              left: thread.words.x,
              top: thread.words.y,
              fontSize: thread.words.size,
              fontWeight: 700,
              lineHeight: 1,
              letterSpacing: "-0.045em",
              whiteSpace: "nowrap",
              color: "var(--hg-accent)",
              transform: "translateY(-54%)",
              ...d(THREAD_START + THREAD_TIME + 250),
            }}
          >
            {words}
          </span>
        ) : null}
        {thread && pointed && sent ? (
          <div
            className="hz-abs wr-tag"
            data-pointed="true"
            style={{
              left: 0,
              top: 0,
              maxWidth: 360,
              // Close to the edge of the screen, the label moves in as far as it is wide.
              transform: `translate(${pointed.x}px, ${pointed.y + (above ? -1 : 1) * (thread.thick / 2 + 10)}px) translate(-${clamp(0, 50 + (50 * (Math.max(0, pointed.x + 180 - thread.w) - Math.max(0, 180 - pointed.x))) / 180, 100)}%, ${above ? -100 : 0}%)`,
            }}
          >
            <div style={{ boxShadow: "0 0 0 4px var(--hg-bg)" }}>
              <div style={{ fontSize: tagSize(vp) * 0.72 }}>
                {format.count(sent.prompts, locale)}
              </div>
              <div style={{ fontSize: labelSize(vp) }}>
                {gt`${plural({ count: sent.prompts }, { one: part`prompt on ${{ date }}`, other: part`prompts on ${{ date }}` })}`}
              </div>
              {title === undefined ? null : (
                <div
                  style={{
                    marginTop: 4,
                    fontSize: labelSize(vp),
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                  }}
                >
                  {title}
                </div>
              )}
            </div>
          </div>
        ) : null}
      </div>
      <div style={{ marginTop: portrait ? 18 : 22 }}>
        <Label vp={vp}>
          <T>
            <Var>{format.longDays(days[0]!.day, days.at(-1)!.day, locale)}</Var>,{" "}
            <Plural
              n={days.length}
              one={
                <>
                  <Num>{days.length}</Num> active day
                </>
              }
            >
              <Num>{days.length}</Num> active days
            </Plural>
          </T>
        </Label>
      </div>
    </Slide>
  );
}

/* ───────────────────────── Title ───────────────────────── */

const LAPS_START = 420;
const LAPS_TIME = 2700;
/** Starts and stops gently, so the first lap can be seen. */
const easeInOut = (t: number) => (t < 0.5 ? 2 * t * t : 1 - (2 - 2 * t) ** 2 / 2);

/** A clock that keeps going round: one lap is all the hours a day has. */
export function WorkdaySlide({ report, vp, threadTitle }: SlideProps) {
  const locale = useLocale();
  const { w, h, m, portrait } = vp;
  const workday = report.workday!;
  const { agentHours, threads } = workday;
  const laps = agentHours / 24;
  const bottom = Math.round(transportBottom(h) + 48 + (portrait ? 26 : 30));
  const top = portrait ? vp.top + headlineSize(vp) * 4 + 66 : vp.top;
  const radius = Math.max(
    40,
    Math.floor(
      portrait
        ? Math.min((w - m * 2) / 2, (h - top - bottom - 34) / 2)
        : Math.min(w * 0.245, (h - top - bottom) / 2),
    ),
  );
  const textRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const startRef = useRef<number | null>(null);
  const [pointed, setPointed] = useState<ReturnType<typeof partAt>>(null);
  const thread = pointed?.thread ?? null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- paints the canvas on every frame while the clock runs, then once for each thread pointed at
  useEffect(() => {
    const context = canvasRef.current?.getContext("2d");
    if (!context) return;
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    context.canvas.width = Math.round(radius * 2 * ratio);
    context.canvas.height = Math.round(radius * 2 * ratio);
    const parts = layLaps(workday);
    let frame = 0;
    const tick = (now: number) => {
      startRef.current = startRef.current ?? now;
      const t = prefersReducedMotion()
        ? 1
        : clamp(0, (now - startRef.current - LAPS_START) / LAPS_TIME, 1);
      paintLaps(context, parts, radius, ratio, easeInOut(t) * laps, thread);
      if (t < 1) frame = requestAnimationFrame(tick);
    };
    tick(performance.now());
    return () => cancelAnimationFrame(frame);
  }, [workday, laps, radius, thread]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the sentence takes the room beside the clock, and only the browser knows how a language wraps in it
  useLayoutEffect(() => {
    const text = textRef.current!;
    const title = text.querySelector("h2")!;
    const words = title.firstElementChild!;
    // The number still counts up, but its room is that of the last one.
    const number = title.querySelector("[data-hours]")!.firstElementChild!;
    const counted = number.textContent;
    number.textContent = format.count(Math.round(agentHours), locale);
    const least = headlineSize(vp);
    const linesAt = (size: number) => {
      title.style.fontSize = `${size}px`;
      return Math.round(title.offsetHeight / size);
    };
    const lines = linesAt(least);
    let next = portrait ? least : Math.floor(least * 1.5);
    const fits = () =>
      linesAt(next) <= lines &&
      words.scrollWidth <= words.clientWidth &&
      text.offsetHeight <= h - top - bottom - 48;
    while (next > least && !fits()) next = Math.max(least, next - 2);
    title.style.fontSize = `${next}px`;
    number.textContent = counted;
  }, [vp, portrait, h, top, bottom, agentHours, locale]);

  const read = (event: { clientX: number; clientY: number; currentTarget: Element }) => {
    // Nothing can be read while the clock still runs.
    if (performance.now() - (startRef.current ?? Infinity) < LAPS_START + LAPS_TIME) return;
    const box = event.currentTarget.getBoundingClientRect();
    setPointed(partAt(layLaps(workday), radius, event.clientX - box.left, event.clientY - box.top));
  };
  const center = pointed ? middleOf(pointed, laps, radius) : null;
  const left = portrait ? (w - radius * 2) / 2 : w - m - radius * 2;
  const title = pointed ? threadTitle(threads[pointed.thread]!.threadId) : undefined;
  const hours = pointed ? threads[pointed.thread]!.hours : 0;
  return (
    <>
      <div
        ref={textRef}
        className="hz-abs"
        style={{ left: m, top: vp.top, width: portrait ? w - m * 2 : left - m - 40 }}
      >
        <h2
          style={{
            margin: 0,
            marginLeft: "-0.03em",
            fontSize: headlineSize(vp),
            fontWeight: 700,
            lineHeight: 1,
            letterSpacing: "-0.05em",
            textWrap: "balance",
          }}
        >
          <span className="hz-mask">
            <span className="hz-up" style={d(60)}>
              <T>
                Your agents worked{" "}
                <span style={{ display: "block", color: "var(--hg-accent)" }}>
                  <Var>
                    <span data-hours>
                      <Count
                        to={agentHours}
                        ms={LAPS_START}
                        dur={LAPS_TIME}
                        ease={easeInOut}
                        fmt={(value) => format.count(Math.max(1, Math.round(value)), locale)}
                      />
                    </span>
                  </Var>{" "}
                  hours
                </span>
                in one day.
              </T>
            </span>
          </span>
        </h2>
        <p
          className="hz-statement hz-fade"
          style={{ marginTop: portrait ? 14 : clamp(10, h * 0.02, 22), ...d(320) }}
        >
          <T>A day only has 24.</T>
        </p>
      </div>
      <div
        className="hz-abs"
        style={{
          left,
          top: portrait ? top : top + (h - top - bottom - radius * 2) / 2,
          width: radius * 2,
          height: radius * 2,
        }}
        onPointerMove={(event) => {
          if (event.pointerType === "mouse") read(event);
        }}
        onPointerLeave={() => setPointed(null)}
        onClick={read}
      >
        <canvas ref={canvasRef} aria-hidden="true" style={{ width: "100%", height: "100%" }} />
        <div
          className="hz-abs"
          style={{
            inset: 0,
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            pointerEvents: "none",
          }}
        >
          <span
            style={{
              fontSize: radius * 0.25,
              fontWeight: 700,
              lineHeight: 1,
              letterSpacing: "-0.05em",
              fontVariantNumeric: "tabular-nums",
            }}
          >
            <Count
              to={laps}
              ms={LAPS_START}
              dur={LAPS_TIME}
              ease={easeInOut}
              fmt={(value) =>
                value.toLocaleString(locale, {
                  minimumFractionDigits: 1,
                  maximumFractionDigits: 1,
                })
              }
            />
          </span>
          <Label vp={vp} strong style={{ fontSize: Math.max(12, radius * 0.07) }}>
            <T>days</T>
          </Label>
        </div>
        {center && pointed ? (
          <div
            className="hz-abs wr-tag"
            data-pointed="true"
            style={{
              left: 0,
              top: 0,
              maxWidth: 360,
              // Close to the edge of the screen, the label moves in as far as it is wide.
              transform: `translate(${center.x}px, ${center.y - 10}px) translate(-${clamp(50, (100 * (center.x + 200 - (w - left))) / 360 + 50, 100)}%, -100%)`,
            }}
          >
            <div>
              <div style={{ fontSize: tagSize(vp) * 0.72 }}>
                {hours < 1
                  ? format.unit(Math.max(1, Math.round(hours * 60)), "minute", locale)
                  : format.unit(Number(hours.toFixed(1)), "hour", locale)}
              </div>
              {title === undefined ? null : (
                <div
                  style={{ fontSize: labelSize(vp), overflow: "hidden", textOverflow: "ellipsis" }}
                >
                  {title}
                </div>
              )}
            </div>
          </div>
        ) : null}
      </div>
      <div className="hz-abs" style={{ left: m, right: m, bottom }}>
        <Label vp={vp}>
          <T>
            <Var>{format.longDay(workday.day, locale)}</Var>,{" "}
            <Plural
              n={threads.length}
              one={
                <>
                  <Num>{threads.length}</Num> thread
                </>
              }
            >
              <Num>{threads.length}</Num> threads
            </Plural>
          </T>
        </Label>
      </div>
    </>
  );
}

/** Why the person earned the title, as one complete sentence. */
function useQualification(report: WrappedReport): string {
  const gt = useGT();
  const locale = useLocale();
  const best = report.rankings[0];
  if (!best) {
    return gt`${{ prompts: format.count(report.prompts, locale) }} prompts this year.`;
  }
  const n = format.count(Math.round(best.value), locale);
  const share = format.percent(best.value, locale);
  const beat = format.beatPercent(best.topPercent, locale);
  switch (best.stat) {
    case "agentsAtOnce":
      return gt`You ran ${{ n }} agents at once, more than ${{ beat }} of people.`;
    case "tasksHandedOff":
      return gt`Your agents handed off ${{ n }} tasks in a month, more than ${{ beat }} of people.`;
    case "agentMinutesPerPrompt":
      return gt`Your agents worked ${{ n }} minutes per prompt, more than ${{ beat }} of people.`;
    case "busiestDay": {
      // The title compares the last weeks. A day before them can stand taller in the city.
      const busiest = report.daily.findLast(({ prompts }) => prompts === best.value);
      return busiest
        ? gt`You sent ${{ n }} prompts on ${{ date: format.longDay(busiest.day, locale) }}, more than ${{ beat }} of people on their busiest day.`
        : gt`You sent ${{ n }} prompts in one day, more than ${{ beat }} of people.`;
    }
    case "nightPrompts":
      return gt`${{ share }} of your prompts came after midnight, more than ${{ beat }} of people.`;
    case "earlyPrompts":
      return gt`${{ share }} of your prompts came from 5 to 9 AM, more than ${{ beat }} of people.`;
    case "weekendPrompts":
      return gt`${{ share }} of your prompts came on weekends, more than ${{ beat }} of people.`;
    case "phonePrompts":
      return gt`${{ share }} of your prompts came from a phone, more than ${{ beat }} of people.`;
  }
}

const tagSize = (vp: Vp) => (vp.portrait ? 24 : clamp(24, vp.w * 0.026, 46));

/** The person's title over their year as a city. The day that earned it goes up last. */
export function TitleSlide({ report, vp }: SlideProps) {
  const gt = useGT();
  const locale = useLocale();
  const name = useWrappedTitle(report.title);
  const qualification = useQualification(report);
  const { w, h, m, portrait } = vp;
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const textRef = useRef<HTMLDivElement>(null);
  const tagRef = useRef<HTMLDivElement>(null);
  const cityRef = useRef<City | null>(null);
  const pointedRef = useRef<City["record"] | null>(null);
  const startRef = useRef<number | null>(null);
  const shortDay = new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });

  // The pointer paints and writes by itself. A render for every building it passes would lag.
  const show = useStableCallback((elapsed: number) => {
    const [city, tag] = [cityRef.current, tagRef.current];
    const context = canvasRef.current?.getContext("2d");
    if (city && context) paintCity(context, city, elapsed, pointedRef.current);
    if (!city || !tag) return;
    const { day, prompts, height, lot } = pointedRef.current ?? city.record;
    const top = pointedRef.current ? lot[3][1] - height : city.peak;
    const [value, what] = tag.firstElementChild!.children;
    value!.textContent = format.count(prompts, locale);
    const date = shortDay.format(Date.parse(day));
    what!.textContent = gt`${plural({ count: prompts }, { one: part`prompt on ${{ date }}`, other: part`prompts on ${{ date }}` })}`;
    tag.dataset.pointed = String(pointedRef.current !== null);
    const half = tag.offsetWidth / 2;
    const x = clamp(m + half, (lot[0][0] + lot[2][0]) / 2, w - m * 0.5 - half);
    tag.style.transform = `translate(${x}px, ${top - 12}px) translate(-50%, -100%)`;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- one pass of requestAnimationFrame paints the city on its canvas, and a new size lays it out again
  useEffect(() => {
    const [canvas, text] = [canvasRef.current, textRef.current];
    if (!canvas || !text) return;
    const city = layCity(
      report,
      vp,
      {
        right: text.offsetLeft + text.offsetWidth + 40,
        // Room for the record's own label, with air above it.
        bottom:
          text.offsetTop +
          text.offsetHeight +
          (tagSize(vp) + labelSize(vp)) * 1.1 +
          clamp(28, vp.h * 0.05, 56),
      },
      vp.h - transportBottom(vp.h) - 48 - (vp.portrait ? 22 : 30),
    );
    cityRef.current = city;
    pointedRef.current = null;
    if (!city) return;
    canvas.width = Math.round(city.w * city.ratio);
    canvas.height = Math.round(city.h * city.ratio);
    const context = canvas.getContext("2d");
    let frame = 0;
    const tick = (now: number) => {
      startRef.current = startRef.current ?? now;
      const elapsed = now - startRef.current;
      if (elapsed >= CITY_DONE || prefersReducedMotion()) return show(Infinity);
      if (context) paintCity(context, city, elapsed, null);
      frame = requestAnimationFrame(tick);
    };
    show(0);
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [report, vp, show]);

  const point = (tower: City["record"] | null) => {
    // Nothing can be read while the city still grows.
    if (performance.now() - (startRef.current ?? Infinity) < CITY_DONE) return;
    if (tower === pointedRef.current) return;
    pointedRef.current = tower;
    show(Infinity);
  };
  const read = (event: { clientX: number; clientY: number; currentTarget: Element }) => {
    const box = event.currentTarget.getBoundingClientRect();
    const city = cityRef.current;
    if (city) point(towerAt(city, event.clientX - box.left, event.clientY - box.top));
  };

  return (
    <div
      className="hz-abs"
      style={{ inset: 0 }}
      onPointerMove={(event) => {
        if (event.pointerType === "mouse") read(event);
      }}
      onPointerLeave={() => point(null)}
      onClick={read}
    >
      <canvas
        ref={canvasRef}
        aria-hidden="true"
        className="hz-abs"
        style={{ inset: 0, width: "100%", height: "100%" }}
      />
      <div
        ref={textRef}
        className="hz-abs"
        style={{
          left: m,
          top: vp.top,
          maxWidth: portrait ? w - m * 2 : w * 0.62,
          pointerEvents: "none",
        }}
      >
        <h2
          style={{
            margin: 0,
            marginLeft: "-0.03em",
            fontSize: portrait
              ? clamp(40, Math.min(w * 0.135, h * 0.074), 96)
              : clamp(44, Math.min(w * 0.076, h * 0.135), 156),
            fontWeight: 700,
            lineHeight: 0.96,
            letterSpacing: "-0.055em",
          }}
        >
          <span className="hz-mask">
            <span className="hz-up" style={d(60)}>
              <T>
                You’re the{" "}
                <span style={{ display: "block", color: "var(--hg-accent)" }}>
                  <Var>{name}</Var>
                </span>
              </T>
            </span>
          </span>
        </h2>
        <p
          className="hz-statement hz-fade"
          style={{ marginTop: portrait ? 12 : clamp(10, h * 0.02, 22), ...d(200) }}
        >
          {qualification}
        </p>
      </div>
      <div ref={tagRef} className="hz-abs wr-tag" style={{ left: 0, top: 0 }}>
        <div className="hz-fade" style={d(RECORD_AT + 260)}>
          <div style={{ fontSize: tagSize(vp) }} />
          <div style={{ fontSize: labelSize(vp) }} />
        </div>
      </div>
    </div>
  );
}
