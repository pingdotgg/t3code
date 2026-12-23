/* oxlint-disable shadcn/no-unknown-classes -- The chapters own their palette */

import type { WrappedFamily } from "@t3tools/contracts/wrapped";
import { startedCurve, type WrappedReport, type WrappedTrend } from "@t3tools/shared/wrappedReport";
import { Num, Plural, T, useGT, useLocale, Var } from "gt-react";
import { type CSSProperties, type ReactNode, useEffect, useRef, useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";

import { FAMILIES, familyColor, familyName, leadingFamily, Logo, shownFamilies } from "./families";
import { formatHourLabel } from "./scene";
import { clamp, d, prefersReducedMotion, smoothPath, transportBottom, type Vp } from "./stage";
import * as format from "./format";

export type SlideId =
  | "start"
  | "families"
  | "mainModel"
  | "handoffs"
  | "hours"
  | "promptsPerDay"
  | "ranking"
  | "agents"
  | "outro"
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

export const LOOKS: Record<Exclude<SlideId, "outro" | "finale">, SlideLook> = {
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
};

/** The start page, the closing line and the card. */
export const ENDING: SlideLook = {
  id: "outro",
  dur: 5000,
  bg: "#D5C4FF",
  ink: "#1C1036",
  dim: "rgba(28,16,54,.72)",
  accent: "#3B1A9E",
  dark: false,
};

/** Which slides a year has enough history for, in order. */
export function slidesOf(report: WrappedReport): ReadonlyArray<SlideId> {
  return [
    "start",
    ...(report.families && familyStory(report.families) ? (["families"] as const) : []),
    ...(report.mainModel ? (["mainModel"] as const) : []),
    ...(report.handoffs?.length ? (["handoffs"] as const) : []),
    ...(report.hours ? (["hours"] as const) : []),
    ...(report.promptsPerDay ? (["promptsPerDay"] as const) : []),
    ...(bestRanking(report) ? (["ranking"] as const) : []),
    ...(report.peakAgents >= 2 && report.peak ? (["agents"] as const) : []),
    "outro",
    "finale",
  ];
}

export interface SlideProps {
  readonly report: WrappedReport;
  readonly vp: Vp;
  readonly look: SlideLook;
}

function Key({ children }: { readonly children: ReactNode }) {
  return <span style={{ color: "var(--hg-accent)", whiteSpace: "nowrap" }}>{children}</span>;
}

function Count({
  to,
  ms = 140,
  dur = 950,
  fmt,
}: {
  readonly to: number;
  readonly ms?: number;
  readonly dur?: number;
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
      const nextText = formatValue(to * (1 - Math.pow(1 - t, 4)));
      if (nextText !== lastText) {
        lastText = nextText;
        el.textContent = nextText;
      }
      if (t < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [to, ms, dur, formatValue]);

  return <span ref={spanRef}>{initialText}</span>;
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

/** One sentence on top and one chart that takes all the room left above the controls. */
function Slide({
  vp,
  title,
  line,
  rank,
  countdown = false,
  loud = false,
  bleed = false,
  children,
}: {
  readonly vp: Vp;
  readonly title: ReactNode;
  readonly line?: ReactNode;
  readonly rank?: number | undefined;
  /** The place starts at 100% and falls to its own number. */
  readonly countdown?: boolean;
  /** A sentence that carries the slide by itself. */
  readonly loud?: boolean;
  /** The chart runs to both edges of the screen. */
  readonly bleed?: boolean;
  readonly children: ReactNode;
}) {
  const locale = useLocale();
  const { w, h, m, portrait } = vp;
  const scale = loud ? (portrait ? 1.2 : 1.4) : 1;
  const size =
    scale *
    (portrait
      ? clamp(36, Math.min(w * 0.122, h * 0.066), 84)
      : clamp(40, Math.min(w * 0.063, h * 0.112), 132));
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
            fontSize: size,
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
            <Num>{report.prompts}</Num>{" "}
            <Plural n={report.prompts} one="prompt">
              prompts
            </Plural>
          </Key>{" "}
          since <Var>{format.longDay(since, locale)}</Var>.
        </T>
      }
      line={<T>Every line is a day.</T>}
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
            <Num>{report.prompts}</Num>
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
  return { first: led[0]!.family, last: led.at(-1)!.family, switches, leaders };
}

export function FamiliesSlide({ report, vp }: SlideProps) {
  const locale = useLocale();
  const families = report.families!;
  const { first, last, switches, leaders } = familyStory(families)!;
  const name = (family: WrappedFamily) => (
    <Named family={family} dark>
      {familyName(family)}
    </Named>
  );
  const roomy = (vp.w - vp.m * 2) / families.length > 46;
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
            You moved from <Var>{name(first)}</Var> to <Var>{name(last)}</Var>.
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
        style={{ display: "flex", flexWrap: "wrap", gap: "6px 18px", marginBottom: 14, ...d(420) }}
      >
        {shownFamilies(families).map((family) => (
          <span
            key={family}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 7,
              fontSize: labelSize(vp) + 3,
              color: familyColor(family, true),
            }}
          >
            {family === "other" ? (
              <span
                style={{ width: 11, height: 11, borderRadius: 3, background: "currentColor" }}
              />
            ) : (
              <Logo family={family} />
            )}
            <Label vp={vp} strong>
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

/* ───────────────────────── Handoffs ───────────────────────── */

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
          <Var>
            <Named family={most!.from.family} dark long>
              {giver}
            </Named>
          </Var>{" "}
          keeps <Var>{takerName}</Var> busy.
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
            It handed over{" "}
            <b>
              <Num>{most!.tasks}</Num>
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
                if (event.pointerType === "mouse") setPointed(ribbon.key);
              }}
              onPointerLeave={(event) => {
                if (event.pointerType === "mouse") setPointed(null);
              }}
              onClick={() =>
                setPointed((current) => (current === ribbon.key && !hovers() ? null : ribbon.key))
              }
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
        <Label vp={vp}>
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

/** The rarest place besides agents at once, which has its own slide. */
const bestRanking = (report: WrappedReport) =>
  report.rankings.find(({ stat }) => stat !== "agentsAtOnce");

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
            <Num>{Math.round(best.value)}</Num> tasks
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
            <Num>{Math.round(best.value)}</Num> minutes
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
            <Num>{Math.round(best.value)}</Num> prompts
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

const HOUR_MS = 3_600_000;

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
        ) : null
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

/* ───────────────────────── Outro ───────────────────────── */

/** The year in the largest type that fits, rolling over to the next one. */
export function OutroSlide({ report, vp }: SlideProps) {
  const year = String(report.year);
  const next = String(report.year + 1);
  const { w, h, m, portrait } = vp;
  // On a phone the four digits stack in two rows, so they fill the height as well.
  const rows = portrait ? [0, 2] : [0];
  const size = portrait
    ? Math.min((w - m * 2) * 0.88, h * 0.325)
    : Math.min((w - m * 2) * 0.436, h * 0.7);
  return (
    <Slide vp={vp} loud title={<T>See you next year.</T>} line={<T>Your card is next.</T>}>
      <div
        role="img"
        aria-label={next}
        style={{
          flex: 1,
          minHeight: 0,
          display: "flex",
          flexDirection: "column",
          justifyContent: "center",
          color: "var(--hg-accent)",
          fontSize: size,
          fontWeight: 700,
          lineHeight: 0.8,
          fontVariantNumeric: "tabular-nums",
          // The empty side of the first "2", so its ink starts on the margin like the words above.
          marginLeft: "-0.062em",
        }}
      >
        {rows.map((row) => (
          <span key={row} aria-hidden="true" style={{ display: "flex" }}>
            {[...next].slice(row, portrait ? row + 2 : 4).map((digit, offset) => {
              const place = row + offset;
              const before = year[place]!;
              return (
                <span
                  key={place}
                  className="hz-lit"
                  style={{
                    height: "0.8em",
                    overflow: "hidden",
                    // Tightens the digits without letter spacing, which would clip their right edge.
                    marginRight: "-0.055em",
                    ...d(160 + place * 90),
                  }}
                >
                  <span
                    className={before === digit ? undefined : "wr-roll"}
                    style={{ display: "block", ...d(1150) }}
                  >
                    {before === digit ? null : <span style={{ display: "block" }}>{before}</span>}
                    <span style={{ display: "block" }}>{digit}</span>
                  </span>
                </span>
              );
            })}
          </span>
        ))}
      </div>
    </Slide>
  );
}
