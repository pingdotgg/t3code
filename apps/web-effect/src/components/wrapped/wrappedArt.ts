import {
  AWAY_THREAD_COLORS,
  awayLanes,
  awayMoment,
  type AwayRun,
} from "@t3tools/client-runtime/state/wrapped-away";
import * as format from "@t3tools/client-runtime/state/wrapped-format";
import {
  clamp,
  prefersReducedMotion,
  transportBottom,
  type Vp,
} from "@t3tools/client-runtime/state/wrapped-stage";
import {
  blockAt,
  layThread,
  paintThread,
  type Thread,
} from "@t3tools/client-runtime/state/wrapped-thread";
import { layLaps, middleOf, paintLaps, partAt } from "@t3tools/client-runtime/state/wrapped-laps";
import type { WrappedReport } from "@t3tools/shared/wrappedReport";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Mount from "effect/ui/Mount";
import * as Component from "effect/ui/Component";
import type * as Html from "effect/ui/html/Html";
import type * as View from "effect/ui/View";
import { familyColor, familyLogo } from "@t3tools/client-runtime/state/wrapped-families";
import type { WrappedFamily } from "@t3tools/contracts/wrapped";
import { msg, plural, part } from "gt-i18n";

import type { messagesFor } from "../../i18n/messages.ts";
import { slideHeadline } from "./wrappedCopy.ts";

// Port of apps/web's slides.tsx art, slide by slide.

type M = ReturnType<typeof messagesFor>;

/** Anything a builder's `children` takes. */
export type Part<Msg> = View.Children<Msg, Scope.Scope>[number];

const HOUR_MS = 3_600_000;

export const ArtPoint = Schema.NullOr(
  Schema.Struct({ share: Schema.Number, threadId: Schema.NullOr(Schema.String) }),
);
export type ArtPoint = typeof ArtPoint.Type;

/**
 * Where a pointer reads a slide's chart: the share of its width, and the thread under it. A mouse
 * reads as it moves and a tap where it lands; leaving the chart reads nothing.
 */
export const PointWrappedArt = Mount.makeStream(
  "PointWrappedArt",
  { args: {} },
  (node: HTMLElement) =>
    Stream.callback<ArtPoint>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const read = (event: PointerEvent | MouseEvent) => {
            const box = node.getBoundingClientRect();
            const target = event.target instanceof Element ? event.target : null;
            const thread = target?.closest<HTMLElement>("[data-thread]")?.dataset.thread;
            Queue.offerUnsafe(queue, {
              share: box.width === 0 ? 0 : (event.clientX - box.left) / box.width,
              threadId: thread ?? null,
            });
          };
          const move = (event: PointerEvent) => {
            if (event.pointerType === "mouse") read(event);
          };
          const leave = () => Queue.offerUnsafe(queue, null);
          node.addEventListener("pointermove", move);
          node.addEventListener("click", read);
          node.addEventListener("pointerleave", leave);
          return () => {
            node.removeEventListener("pointermove", move);
            node.removeEventListener("click", read);
            node.removeEventListener("pointerleave", leave);
          };
        }),
        (cleanup) => Effect.sync(cleanup),
      ),
    ),
);

export const headlineSize = ({ w, h, portrait }: Vp) =>
  portrait
    ? clamp(36, Math.min(w * 0.122, h * 0.066), 84)
    : clamp(40, Math.min(w * 0.063, h * 0.112), 132);

export const labelSize = (vp: Vp) => (vp.portrait ? 13 : clamp(13, vp.w * 0.0112, 18));

export const tagSize = (vp: Vp) => (vp.portrait ? 24 : clamp(24, vp.w * 0.026, 46));

/** apps/web's stage `d`: when a part's entrance starts. */
export const d = (ms: number) => ({ "--d": `${Math.round(ms)}ms` });

/** apps/web's Label: a small line of the chart's own text. */
export const label = <Msg>(
  h: Html.H<Msg>,
  vp: Vp,
  strong: boolean,
  style: Record<string, string>,
  ...text: ReadonlyArray<Part<Msg>>
) =>
  h.span
    .style({
      fontSize: `${labelSize(vp)}px`,
      fontWeight: "600",
      lineHeight: "1.2",
      letterSpacing: "-0.01em",
      whiteSpace: "nowrap",
      color: strong ? "var(--hg-ink)" : "var(--hg-dim)",
      ...style,
    })
    .children(...text);

/** Slows down like a wheel that stops. */
export const easeOut = (t: number) => 1 - (1 - t) ** 4;
/** Starts and stops gently, so the first lap can be seen. */
export const easeInOut = (t: number) => (t < 0.5 ? 2 * t * t : 1 - (2 - 2 * t) ** 2 / 2);

const CountKind = Schema.Literals(["count", "atLeastOne", "dollars", "days", "top"]);
type CountKind = typeof CountKind.Type;

const formatCount = (kind: CountKind, value: number, locale: string) => {
  switch (kind) {
    case "count":
      return format.count(Math.round(value), locale);
    case "atLeastOne":
      return format.count(Math.max(1, Math.round(value)), locale);
    case "dollars":
      return format.dollars(value, locale);
    case "days":
      return value.toLocaleString(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
    case "top":
      // A place that counts down from 100%: the value is how many are ruled out.
      return format.topPercent(100 - value, locale);
  }
};

/** apps/web's Count: writes a number counting up into its node, once, on animation frames. */
const CountUp = Mount.make(
  "CountWrappedNumber",
  {
    args: {
      to: Schema.Number,
      ms: Schema.Number,
      dur: Schema.Number,
      ease: Schema.Literals(["out", "inOut"]),
      kind: CountKind,
      locale: Schema.String,
    },
  },
  (node: HTMLElement, { to, ms, dur, ease, kind, locale }) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        if (prefersReducedMotion()) return 0;
        const curve = ease === "out" ? easeOut : easeInOut;
        let frame = 0;
        let start = 0;
        const tick = (now: number) => {
          if (start === 0) start = now;
          const t = clamp(0, (now - start - ms) / dur, 1);
          const text = formatCount(kind, to * curve(t), locale);
          if (node.textContent !== text) node.textContent = text;
          if (t < 1) frame = requestAnimationFrame(tick);
        };
        node.textContent = formatCount(kind, 0, locale);
        frame = requestAnimationFrame(tick);
        return frame;
      }),
      (frame) => Effect.sync(() => cancelAnimationFrame(frame)),
    ).pipe(Effect.as(Component.noop)),
);

/**
 * A number that counts up inside a sentence. The final number holds the width and is what is
 * read out; the count runs over it.
 */
export const counter = <Msg>(
  h: Html.H<Msg>,
  options: {
    readonly to: number;
    readonly kind: CountKind;
    readonly locale: string;
    readonly ms?: number;
    readonly dur?: number;
    readonly ease?: "out" | "inOut";
  },
) => {
  const { to, kind, locale, ms = 140, dur = 950, ease = "out" } = options;
  return h.span
    .style({
      position: "relative",
      display: "inline-block",
      whiteSpace: "nowrap",
      fontVariantNumeric: "tabular-nums",
    })
    .children(
      h.span.style({ color: "transparent" }).children(formatCount(kind, to, locale)),
      h.span
        .attr("aria-hidden", "true")
        .style({ position: "absolute", inset: "0", textAlign: "right" })
        .onMount(CountUp({ to, ms, dur, ease, kind, locale }))
        .children(formatCount(kind, to, locale)),
    );
};

/** apps/web's Passed: counts the marks a sweep has passed, from 0 to 1 on its way. */
const CountPassed = Mount.make(
  "CountWrappedPassed",
  {
    args: {
      marks: Schema.Array(Schema.Number),
      delay: Schema.Number,
      duration: Schema.Number,
      locale: Schema.String,
    },
  },
  (node: HTMLElement, { marks, delay, duration, locale }) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        if (prefersReducedMotion()) return 0;
        const [zeros, number] = [node.children[0], node.children[1]];
        const total = format.count(marks.length, locale);
        let frame = 0;
        let start = 0;
        const tick = (now: number) => {
          if (start === 0) start = now;
          const at = (now - start - delay) / duration;
          const shown =
            at >= 1 ? total : format.count(marks.filter((place) => place <= at).length, locale);
          if (number) number.textContent = shown;
          if (zeros) zeros.textContent = "0".repeat(Math.max(0, total.length - shown.length));
          if (at < 1) frame = requestAnimationFrame(tick);
        };
        frame = requestAnimationFrame(tick);
        return frame;
      }),
      (frame) => Effect.sync(() => cancelAnimationFrame(frame)),
    ).pipe(Effect.as(Component.noop)),
);

export const passed = <Msg>(
  h: Html.H<Msg>,
  options: {
    readonly marks: ReadonlyArray<number>;
    readonly delay: number;
    readonly duration: number;
    readonly locale: string;
    /** Fills the empty places with faint zeros, for a count inside a sentence. */
    readonly zeros?: boolean;
  },
) => {
  const { marks, delay, duration, locale } = options;
  const total = format.count(marks.length, locale);
  return h.span
    .style({
      position: "relative",
      display: "inline-block",
      whiteSpace: "nowrap",
      fontVariantNumeric: "tabular-nums",
    })
    .children(
      h.span.style({ color: "transparent" }).children(total),
      h.span
        .attr("aria-hidden", "true")
        .style({ position: "absolute", inset: "0", textAlign: "right" })
        .onMount(CountPassed({ marks: [...marks].sort((a, b) => a - b), delay, duration, locale }))
        .children(
          h.span.style({ opacity: options.zeros === true ? "0.22" : "0" }),
          h.span.children(total),
        ),
    );
};

/** A family's logo in the colour and size of the text around it. */
export const logo = <Msg>(
  h: Html.H<Msg>,
  family: WrappedFamily,
  style: Record<string, string> = {},
) => {
  const mark = familyLogo(family);
  if (!mark) return null;
  return h.svg
    .attr("viewBox", `${mark.x} ${mark.y} ${mark.w} ${mark.h}`)
    .attr("aria-hidden", "true")
    .attr("fill", "currentColor")
    .style({ width: "1em", height: "1em", flex: "none", ...style })
    .children(
      ...mark.paths.map(({ d: path, fillRule }) =>
        h.path.key(path).attr("d", path).attr("fill-rule", fillRule),
      ),
    );
};

/** apps/web's Named: a name in a headline behind its logo, which stands as tall as the capitals. */
export const named = <Msg>(
  h: Html.H<Msg>,
  family: WrappedFamily,
  name: string,
  options: { readonly dark?: boolean; readonly color?: string; readonly long?: boolean } = {},
) =>
  h.span
    .style({
      color: options.color ?? familyColor(family, options.dark ?? false),
      ...(options.long === true
        ? {
            display: "inline-block",
            maxWidth: "100%",
            overflowWrap: "break-word",
            // Balanced lines would split "GPT-5.3" at its hyphen.
            textWrap: "wrap",
          }
        : { whiteSpace: "nowrap" }),
    })
    .children(
      logo(h, family, {
        display: "inline-block",
        width: "0.76em",
        height: "0.76em",
        marginRight: "0.16em",
        verticalAlign: "-0.02em",
      }),
      name,
    );

/** apps/web's Key: moves to the next line in one piece, in the slide's accent. */
export const key = <Msg>(h: Html.H<Msg>, ...children: ReadonlyArray<Part<Msg>>) =>
  h.span.style({ color: "var(--hg-accent)", display: "inline-block" }).children(...children);

/**
 * A translated sentence with some of its parts drawn: each part's text is found in order and
 * replaced by its view. A translation that words a part otherwise shows it as plain text.
 */
export const marked = <Msg>(
  text: string,
  parts: ReadonlyArray<{ readonly text: string; readonly view: Part<Msg> }>,
): ReadonlyArray<Part<Msg>> => {
  const out: Array<Part<Msg>> = [];
  let rest = text;
  for (const part of parts) {
    const at = part.text === "" ? -1 : rest.indexOf(part.text);
    if (at < 0) continue;
    if (at > 0) out.push(rest.slice(0, at));
    out.push(part.view);
    rest = rest.slice(at + part.text.length);
  }
  if (rest !== "") out.push(rest);
  return out;
};

/** apps/web's Slide: one sentence on top and one chart that takes all the room above the controls. */
export const slideFrame = <Msg>(
  h: Html.H<Msg>,
  vp: Vp,
  options: {
    readonly title: string | ReadonlyArray<Part<Msg>>;
    readonly line?: string | ReadonlyArray<Part<Msg>> | null | undefined;
    /** The slide's place, before its line. */
    readonly rank?:
      | {
          readonly percent: number;
          readonly text: (place: Part<Msg>) => ReadonlyArray<Part<Msg>>;
          readonly countdown?: boolean;
          readonly locale: string;
        }
      | undefined;
    /** The chart runs to both edges of the screen. */
    readonly bleed?: boolean;
    readonly chart: Part<Msg>;
  },
) => {
  const { rank } = options;
  const line =
    options.line === undefined || options.line === null
      ? []
      : typeof options.line === "string"
        ? [options.line]
        : options.line;
  return h.div
    .class("hz-abs")
    .style({
      inset: `${vp.top}px 0 ${Math.round(transportBottom(vp.h) + 48 + (vp.portrait ? 26 : 22))}px`,
      display: "flex",
      flexDirection: "column",
    })
    .children(
      h.div.style({ padding: `0 ${vp.m}px`, flex: "none" }).children(
        h.h2
          .style({
            margin: "0",
            marginLeft: "-0.03em",
            fontSize: `${headlineSize(vp)}px`,
            fontWeight: "700",
            lineHeight: "1",
            letterSpacing: "-0.05em",
            textWrap: "balance",
            ...(vp.portrait ? {} : { maxWidth: "15.5em" }),
          })
          .children(
            h.span.class("hz-mask").children(
              h.span
                .class("hz-up")
                .style(d(120))
                .children(...(typeof options.title === "string" ? [options.title] : options.title)),
            ),
          ),
        line.length === 0 && rank === undefined
          ? null
          : h.div
              .class("hz-fade")
              .style({
                display: "flex",
                flexWrap: "wrap",
                alignItems: "center",
                gap: vp.portrait ? "10px 12px" : "10px 18px",
                marginTop: `${vp.portrait ? 14 : clamp(10, vp.h * 0.02, 22)}px`,
                ...d(320),
              })
              .children(
                h.p.class("hz-statement").children(
                  rank === undefined
                    ? null
                    : h.b.style({ color: "var(--hg-accent)" }).children(
                        ...rank.text(
                          rank.countdown === true
                            ? counter(h, {
                                to: 100 - rank.percent,
                                kind: "top",
                                locale: rank.locale,
                                ms: OUT_DELAY,
                                dur: OUT_DURATION,
                              })
                            : format.topPercent(rank.percent, rank.locale),
                        ),
                      ),
                  rank === undefined || line.length === 0 ? null : " ",
                  ...line,
                ),
              ),
      ),
      h.div
        .style({
          flex: "1",
          minHeight: "0",
          display: "flex",
          flexDirection: "column",
          marginTop: `${clamp(16, vp.h * 0.034, 40)}px`,
          ...(options.bleed === true ? {} : { padding: `0 ${vp.m}px` }),
        })
        .children(options.chart),
    );
};

/** How long the ranking slide takes to rule everyone else out. */
export const OUT_DELAY = 650;
export const OUT_DURATION = 2100;

const AWAY_TIME = 2600;
export const SWEEP_DELAY = 350;

const hoursText = (value: number, locale: string) =>
  value.toLocaleString(locale, { maximumFractionDigits: value < 10 ? 1 : 0 });

/** The break in which agents worked the most. A pointer reads any moment of it. */
export const awaySlide = <Msg>(
  h: Html.H<Msg>,
  options: {
    readonly report: WrappedReport;
    readonly vp: Vp;
    readonly m: M;
    readonly locale: string;
    readonly title: string;
    readonly point: ArtPoint;
    readonly threadTitle: (threadId: string) => string | undefined;
    readonly onPoint: (point: ArtPoint) => Msg;
  },
) => {
  const { report, vp, m, locale, point } = options;
  const away = report.away!;
  const { startedAt, endedAt, spans } = away;
  const threads = Array.from(new Set(spans.map(({ threadId }) => threadId)));
  const lanes = awayLanes(spans);
  const length = endedAt - startedAt;
  const place = (time: number) => ((time - startedAt) / length) * 100;
  const clock = (time: number) =>
    new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }).format(time);
  const runs = (span: AwayRun, time: number) => span.startedAt <= time && span.endedAt > time;
  const pointed = point === null ? null : awayMoment(away, point.share);
  const title =
    pointed === null || point?.threadId == null ? undefined : options.threadTitle(point.threadId);
  const half = vp.portrait ? 84 : title === undefined ? 130 : 220;
  const count = pointed === null ? 0 : spans.filter((span) => runs(span, pointed)).length;
  const time = {
    fontSize: `${vp.portrait ? 16 : clamp(17, vp.w * 0.016, 26)}px`,
    fontWeight: "700",
  };
  const faded = { opacity: pointed === null ? "1" : "0.4" };
  const lit = (span: AwayRun) =>
    pointed === null ||
    (title === undefined ? runs(span, pointed) : span.threadId === point?.threadId);
  return slideFrame(h, vp, {
    title: options.title,
    line: m(
      msg`You sent no prompts for ${{ hours: hoursText(Math.round(length / HOUR_MS), locale) }} hours. Up to ${{ count: lanes.length.toLocaleString(locale) }} agents kept working.`,
    ),
    chart: h.div.class("contents").children(
      h.div
        .style({
          position: "relative",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          marginBottom: "12px",
        })
        .children(
          label(h, vp, true, { ...time, ...faded }, clock(startedAt)),
          label(h, vp, true, { ...time, ...faded }, clock(endedAt)),
          pointed === null
            ? null
            : h.span.attr("data-wrapped-pointed", "").children(
                label(
                  h,
                  vp,
                  true,
                  {
                    ...time,
                    position: "absolute",
                    left: `clamp(${half}px, ${place(pointed)}%, calc(100% - ${half}px))`,
                    maxWidth: `${half * 2}px`,
                    boxSizing: "border-box",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    padding: "0.24em 0.6em",
                    borderRadius: "999px",
                    background: "var(--hg-ink)",
                    color: "var(--hg-bg)",
                    transform: "translateX(-50%)",
                    fontVariantNumeric: "tabular-nums",
                    pointerEvents: "none",
                  },
                  title ??
                    m(
                      msg`${{ time: clock(pointed) }}, ${plural({ count }, { one: part`${{ agents: count.toLocaleString(locale) }} agent`, other: part`${{ agents: count.toLocaleString(locale) }} agents` })}`,
                    ),
                ),
              ),
        ),
      h.div
        .attr("data-wrapped-art", "away")
        .style({
          position: "relative",
          flex: "1",
          minHeight: "0",
          display: "flex",
          flexDirection: "column",
        })
        .onMount(PointWrappedArt({}).pipe(Mount.map(options.onPoint)))
        .children(
          // One reveal for all of them: a busy break has thousands of runs, too many to animate each.
          h.div
            .class("wr-reveal")
            .style({
              flex: "1",
              minHeight: "0",
              display: "flex",
              flexDirection: "column",
              animationDuration: `${AWAY_TIME}ms`,
              animationTimingFunction: "linear",
              "--d": `${SWEEP_DELAY}ms`,
            })
            .children(
              ...lanes.map((lane) =>
                h.div
                  .key(`${lane[0]!.startedAt} ${lane[0]!.threadId}`)
                  .style({ position: "relative", flex: "1", minHeight: "0", maxHeight: "84px" })
                  .children(
                    ...lane.map((span) =>
                      h.span
                        .key(String(span.startedAt))
                        .attr("data-thread", span.threadId)
                        .style({
                          position: "absolute",
                          top: "9%",
                          bottom: "9%",
                          left: `${place(span.startedAt)}%`,
                          width: `max(3px, calc(${place(span.endedAt) - place(span.startedAt)}% - 2px))`,
                          borderRadius: "4px",
                          background:
                            AWAY_THREAD_COLORS[
                              threads.indexOf(span.threadId) % AWAY_THREAD_COLORS.length
                            ]!,
                          opacity: lit(span) ? "1" : "0.22",
                          transition: "opacity 140ms ease-out",
                        }),
                    ),
                  ),
              ),
            ),
          pointed === null
            ? null
            : h.div.attr("aria-hidden", "true").style({
                position: "absolute",
                top: "-6px",
                bottom: "0",
                left: `${place(pointed)}%`,
                width: "2px",
                background: "var(--hg-ink)",
                pointerEvents: "none",
              }),
        ),
      h.div
        .style({ marginTop: "14px" })
        .children(
          label(
            h,
            vp,
            false,
            {},
            new Intl.DateTimeFormat(locale, { month: "long", day: "numeric" }).format(startedAt),
          ),
        ),
    ),
  });
};

const THREAD_START = 300;
const THREAD_TIME = 2300;
const LongestThread = Schema.declare(
  (input: unknown): input is NonNullable<WrappedReport["longestThread"]> =>
    typeof input === "object" && input !== null,
);

export const ThreadPoint = Schema.NullOr(
  Schema.Struct({
    day: Schema.Number,
    x: Schema.Number,
    y: Schema.Number,
    thick: Schema.Number,
    w: Schema.Number,
  }),
);
export type ThreadPoint = typeof ThreadPoint.Type;

/**
 * The longest thread on its canvas: laid out to fill the box, grown once over its first seconds,
 * painted again for each day pointed at, and read by a pointer once it has grown.
 */
export const PaintWrappedThread = Mount.makeStream(
  "PaintWrappedThread",
  { args: { longest: LongestThread, day: Schema.NullOr(Schema.Number) } },
  (node: HTMLElement, args, changes) =>
    Stream.callback<ThreadPoint>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const canvas = node.querySelector("canvas");
          const context = canvas?.getContext("2d");
          let thread: Thread | null = null;
          let day = args.day;
          let frame = 0;
          const startedAt = performance.now();
          const paint = () => {
            cancelAnimationFrame(frame);
            if (!context || !thread) return;
            const ratio = Math.min(window.devicePixelRatio || 1, 2);
            context.canvas.width = Math.round(thread.w * ratio);
            context.canvas.height = Math.round(thread.h * ratio);
            const tick = (now: number) => {
              if (!thread) return;
              const t = prefersReducedMotion()
                ? 1
                : clamp(0, (now - startedAt - THREAD_START) / THREAD_TIME, 1);
              paintThread(context, thread, ratio, easeInOut(t) * thread.length, day);
              if (t < 1) frame = requestAnimationFrame(tick);
            };
            tick(performance.now());
          };
          const lay = () => {
            if (node.clientWidth === 0 || node.clientHeight === 0) return;
            Queue.offerUnsafe(queue, null);
            thread = layThread(args.longest, node.clientWidth, node.clientHeight);
            paint();
          };
          const read = (event: PointerEvent | MouseEvent) => {
            if (!thread || performance.now() - startedAt < THREAD_START + THREAD_TIME) return;
            const box = node.getBoundingClientRect();
            const block = blockAt(thread, event.clientX - box.left, event.clientY - box.top);
            Queue.offerUnsafe(
              queue,
              block === null ? null : { ...block, thick: thread.thick, w: thread.w },
            );
          };
          const move = (event: PointerEvent) => {
            if (event.pointerType === "mouse") read(event);
          };
          const leave = () => Queue.offerUnsafe(queue, null);
          const observer = new ResizeObserver(lay);
          observer.observe(node);
          node.addEventListener("pointermove", move);
          node.addEventListener("click", read);
          node.addEventListener("pointerleave", leave);
          const stop = () => {
            cancelAnimationFrame(frame);
            observer.disconnect();
            node.removeEventListener("pointermove", move);
            node.removeEventListener("click", read);
            node.removeEventListener("pointerleave", leave);
          };
          const pointAt = (next: number | null) => {
            if (next === day) return;
            day = next;
            paint();
          };
          return { stop, pointAt };
        }),
        ({ stop }) => Effect.sync(stop),
      ).pipe(
        Effect.flatMap(({ pointAt }) =>
          Effect.forkScoped(
            Stream.runForEach(changes, (next) => Effect.sync(() => pointAt(next.day))),
          ),
        ),
      ),
    ),
);

/** The thread itself, a block for every prompt, folded until it fits. A new day changes color. */
export const longestThreadSlide = <Msg>(
  h: Html.H<Msg>,
  options: {
    readonly report: WrappedReport;
    readonly vp: Vp;
    readonly m: M;
    readonly locale: string;
    readonly title: string;
    readonly point: ThreadPoint;
    readonly threadTitle: (threadId: string) => string | undefined;
    readonly onPoint: (point: ThreadPoint) => Msg;
  },
) => {
  const { report, vp, m, locale, point } = options;
  const longest = report.longestThread!;
  const { days } = longest;
  const sent = point === null ? null : (days[point.day] ?? null);
  const title = point === null ? undefined : options.threadTitle(longest.threadId);
  // The first rows have the sentence right above them.
  const above = point !== null && point.y - point.thick / 2 > 110;
  const date = sent === null ? "" : format.shortDay(sent.day, locale);
  return slideFrame(h, vp, {
    title: options.title,
    chart: h.div.class("contents").children(
      h.div
        .attr("data-wrapped-art", "longestThread")
        .style({ position: "relative", flex: "1", minHeight: "0" })
        .onMount(
          PaintWrappedThread({ longest, day: point?.day ?? null }).pipe(Mount.map(options.onPoint)),
        )
        .children(
          h.canvas
            .attr("aria-hidden", "true")
            .style({ position: "absolute", inset: "0", width: "100%", height: "100%" }),
          point === null || sent === null
            ? null
            : h.div
                .class("hz-abs wr-tag")
                .attr("data-pointed", "true")
                .attr("data-wrapped-pointed", "")
                .style({
                  left: "0",
                  top: "0",
                  maxWidth: "360px",
                  // Close to the edge of the screen, the label moves in as far as it is wide.
                  transform: `translate(${point.x}px, ${point.y + (above ? -1 : 1) * (point.thick / 2 + 10)}px) translate(-${clamp(0, 50 + (50 * (Math.max(0, point.x + 180 - point.w) - Math.max(0, 180 - point.x))) / 180, 100)}%, ${above ? -100 : 0}%)`,
                })
                .children(
                  h.div.style({ boxShadow: "0 0 0 4px var(--hg-bg)" }).children(
                    h.div
                      .style({ fontSize: `${tagSize(vp) * 0.72}px` })
                      .children(format.count(sent.prompts, locale)),
                    h.div
                      .style({ fontSize: `${labelSize(vp)}px` })
                      .children(
                        m(
                          msg`${plural({ count: sent.prompts }, { one: part`prompt on ${{ date }}`, other: part`prompts on ${{ date }}` })}`,
                        ),
                      ),
                    title === undefined
                      ? null
                      : h.div
                          .style({
                            marginTop: "4px",
                            fontSize: `${labelSize(vp)}px`,
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                          })
                          .children(title),
                  ),
                ),
        ),
      h.div
        .style({ marginTop: vp.portrait ? "18px" : "22px" })
        .children(
          label(
            h,
            vp,
            false,
            {},
            m(
              msg`${{ range: format.longDays(days[0]!.day, days.at(-1)!.day, locale) }}, ${plural({ count: days.length }, { one: part`${{ days: days.length.toLocaleString(locale) }} active day`, other: part`${{ days: days.length.toLocaleString(locale) }} active days` })}`,
            ),
          ),
        ),
    ),
  });
};

const LAPS_START = 420;
const LAPS_TIME = 2700;

const Workday = Schema.declare(
  (input: unknown): input is NonNullable<WrappedReport["workday"]> =>
    typeof input === "object" && input !== null,
);

export const LapPoint = Schema.NullOr(
  Schema.Struct({
    thread: Schema.Number,
    lap: Schema.Number,
    from: Schema.Number,
    to: Schema.Number,
  }),
);
export type LapPoint = typeof LapPoint.Type;

/**
 * The workday's clock on its canvas: run once over its first seconds, painted again for each
 * thread pointed at, and read by a pointer once it has stopped.
 */
export const PaintWrappedLaps = Mount.makeStream(
  "PaintWrappedLaps",
  {
    args: { workday: Workday, radius: Schema.Number, thread: Schema.NullOr(Schema.Number) },
  },
  (node: HTMLElement, args, changes) =>
    Stream.callback<LapPoint>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const context = node.querySelector("canvas")?.getContext("2d");
          const parts = layLaps(args.workday);
          const laps = args.workday.agentHours / 24;
          let { radius, thread } = args;
          let frame = 0;
          const startedAt = performance.now();
          const paint = () => {
            cancelAnimationFrame(frame);
            if (!context) return;
            const ratio = Math.min(window.devicePixelRatio || 1, 2);
            context.canvas.width = Math.round(radius * 2 * ratio);
            context.canvas.height = Math.round(radius * 2 * ratio);
            const tick = (now: number) => {
              const t = prefersReducedMotion()
                ? 1
                : clamp(0, (now - startedAt - LAPS_START) / LAPS_TIME, 1);
              paintLaps(context, parts, radius, ratio, easeInOut(t) * laps, thread);
              if (t < 1) frame = requestAnimationFrame(tick);
            };
            tick(performance.now());
          };
          // Nothing can be read while the clock still runs.
          const read = (event: PointerEvent | MouseEvent) => {
            if (performance.now() - startedAt < LAPS_START + LAPS_TIME) return;
            const box = node.getBoundingClientRect();
            Queue.offerUnsafe(
              queue,
              partAt(parts, radius, event.clientX - box.left, event.clientY - box.top),
            );
          };
          const move = (event: PointerEvent) => {
            if (event.pointerType === "mouse") read(event);
          };
          const leave = () => Queue.offerUnsafe(queue, null);
          node.addEventListener("pointermove", move);
          node.addEventListener("click", read);
          node.addEventListener("pointerleave", leave);
          paint();
          const stop = () => {
            cancelAnimationFrame(frame);
            node.removeEventListener("pointermove", move);
            node.removeEventListener("click", read);
            node.removeEventListener("pointerleave", leave);
          };
          const follow = (next: { readonly radius: number; readonly thread: number | null }) => {
            if (next.radius === radius && next.thread === thread) return;
            radius = next.radius;
            thread = next.thread;
            paint();
          };
          return { stop, follow };
        }),
        ({ stop }) => Effect.sync(stop),
      ).pipe(
        Effect.flatMap(({ follow }) =>
          Effect.forkScoped(Stream.runForEach(changes, (next) => Effect.sync(() => follow(next)))),
        ),
      ),
    ),
);

/**
 * apps/web's workday sentence: as large as it fits beside the clock, up to half again its usual
 * size, in no more lines than it has at that size. Only the browser knows how a language wraps.
 */
const FitWrappedHeadline = Mount.make(
  "FitWrappedHeadline",
  { args: { least: Schema.Number, most: Schema.Number, room: Schema.Number } },
  (text: HTMLElement, { least, most, room }) =>
    Effect.sync(() => {
      const title = text.querySelector("h2");
      const words = title?.firstElementChild;
      if (!title || !words) return Component.noop;
      const linesAt = (size: number) => {
        title.style.fontSize = `${size}px`;
        return Math.round(title.offsetHeight / size);
      };
      const lines = linesAt(least);
      let next = most;
      const fits = () =>
        linesAt(next) <= lines &&
        words.scrollWidth <= words.clientWidth &&
        text.offsetHeight <= room;
      while (next > least && !fits()) next = Math.max(least, next - 2);
      title.style.fontSize = `${next}px`;
      return Component.noop;
    }),
);

/** A clock that keeps going round: one lap is all the hours a day has. */
export const workdaySlide = <Msg>(
  h: Html.H<Msg>,
  options: {
    readonly report: WrappedReport;
    readonly vp: Vp;
    readonly m: M;
    readonly locale: string;
    readonly point: LapPoint;
    readonly threadTitle: (threadId: string) => string | undefined;
    readonly onPoint: (point: LapPoint) => Msg;
  },
) => {
  const { report, vp, m: t, locale, point } = options;
  const { w, h: height, m, portrait } = vp;
  const workday = report.workday!;
  const { agentHours, threads } = workday;
  const laps = agentHours / 24;
  const bottom = Math.round(transportBottom(height) + 48 + (portrait ? 26 : 30));
  const top = portrait ? vp.top + headlineSize(vp) * 4 + 28 : vp.top;
  const radius = Math.max(
    40,
    Math.floor(
      portrait
        ? Math.min((w - m * 2) / 2, (height - top - bottom - 34) / 2)
        : Math.min(w * 0.245, (height - top - bottom) / 2),
    ),
  );
  const center = point === null ? null : middleOf(point, laps, radius);
  const left = portrait ? (w - radius * 2) / 2 : w - m - radius * 2;
  const pointedThread = point === null ? undefined : threads[point.thread];
  const title =
    pointedThread === undefined ? undefined : options.threadTitle(pointedThread.threadId);
  const hours = pointedThread?.hours ?? 0;
  const counted = format.count(Math.max(1, Math.round(agentHours)), locale);
  const hoursKey = t(msg`${{ hours: counted }} hours`);
  return h.div.class("contents").children(
    h.div
      .key(`${w}x${height}`)
      .class("hz-abs")
      .onMount(
        FitWrappedHeadline({
          least: headlineSize(vp),
          most: portrait ? headlineSize(vp) : Math.floor(headlineSize(vp) * 1.5),
          room: height - top - bottom - 48,
        }),
      )
      .style({
        left: `${m}px`,
        top: `${vp.top}px`,
        width: `${portrait ? w - m * 2 : left - m - 40}px`,
      })
      .children(
        h.h2
          .style({
            margin: "0",
            marginLeft: "-0.03em",
            fontSize: `${headlineSize(vp)}px`,
            fontWeight: "700",
            lineHeight: "1",
            letterSpacing: "-0.05em",
            textWrap: "balance",
          })
          .children(
            h.span.class("hz-mask").children(
              h.span
                .class("hz-up")
                .style(d(60))
                .children(
                  ...marked(slideHeadline(t, "workday", report, locale), [
                    {
                      text: hoursKey,
                      view: h.span.style({ display: "block", color: "var(--hg-accent)" }).children(
                        ...marked(hoursKey, [
                          {
                            text: counted,
                            view: counter(h, {
                              to: agentHours,
                              kind: "atLeastOne",
                              locale,
                              ms: LAPS_START,
                              dur: LAPS_TIME,
                              ease: "inOut",
                            }),
                          },
                        ]),
                      ),
                    },
                  ]),
                ),
            ),
          ),
      ),
    h.div
      .attr("data-wrapped-art", "workday")
      .class("hz-abs")
      .style({
        left: `${left}px`,
        top: `${portrait ? top : top + (height - top - bottom - radius * 2) / 2}px`,
        width: `${radius * 2}px`,
        height: `${radius * 2}px`,
      })
      .onMount(
        PaintWrappedLaps({ workday, radius, thread: point?.thread ?? null }).pipe(
          Mount.map(options.onPoint),
        ),
      )
      .children(
        h.canvas.attr("aria-hidden", "true").style({ width: "100%", height: "100%" }),
        h.div
          .class("hz-abs")
          .style({
            inset: "0",
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            pointerEvents: "none",
          })
          .children(
            h.span
              .style({
                fontSize: `${radius * 0.25}px`,
                fontWeight: "700",
                lineHeight: "1",
                letterSpacing: "-0.05em",
                fontVariantNumeric: "tabular-nums",
              })
              .children(
                counter(h, {
                  to: laps,
                  kind: "days",
                  locale,
                  ms: LAPS_START,
                  dur: LAPS_TIME,
                  ease: "inOut",
                }),
              ),
            label(h, vp, true, { fontSize: `${Math.max(12, radius * 0.07)}px` }, t(msg("days"))),
          ),
        center === null
          ? null
          : h.div
              .class("hz-abs wr-tag")
              .attr("data-pointed", "true")
              .attr("data-wrapped-pointed", "")
              .style({
                left: "0",
                top: "0",
                maxWidth: "360px",
                // Close to the edge of the screen, the label moves in as far as it is wide.
                transform: `translate(${center.x}px, ${center.y - 10}px) translate(-${clamp(50, (100 * (center.x + 200 - (w - left))) / 360 + 50, 100)}%, -100%)`,
              })
              .children(
                h.div.children(
                  h.div
                    .style({ fontSize: `${tagSize(vp) * 0.72}px` })
                    .children(
                      hours < 1
                        ? format.unit(Math.max(1, Math.round(hours * 60)), "minute", locale)
                        : format.unit(Number(hours.toFixed(1)), "hour", locale),
                    ),
                  title === undefined
                    ? null
                    : h.div
                        .style({
                          fontSize: `${labelSize(vp)}px`,
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                        })
                        .children(title),
                ),
              ),
      ),
    h.div
      .class("hz-abs")
      .style({ left: `${m}px`, right: `${m}px`, bottom: `${bottom}px` })
      .children(
        label(
          h,
          vp,
          false,
          {},
          t(
            msg`${{ day: format.longDay(workday.day, locale) }}, ${plural({ count: threads.length }, { one: part`${{ threads: threads.length.toLocaleString(locale) }} thread`, other: part`${{ threads: threads.length.toLocaleString(locale) }} threads` })}`,
          ),
        ),
      ),
  );
};
