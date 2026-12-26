import {
  AWAY_THREAD_COLORS,
  awayLanes,
  awayMoment,
  type AwayRun,
} from "@t3tools/client-runtime/state/wrapped-away";
import { clamp, transportBottom, type Vp } from "@t3tools/client-runtime/state/wrapped-stage";
import type { WrappedReport } from "@t3tools/shared/wrappedReport";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Mount from "effect/ui/Mount";
import type * as Html from "effect/ui/html/Html";
import { msg, plural, part } from "gt-i18n";

import type { messagesFor } from "../../i18n/messages.ts";

// Port of apps/web's slides.tsx art, slide by slide.

type M = ReturnType<typeof messagesFor>;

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

const headlineSize = ({ w, h, portrait }: Vp) =>
  portrait
    ? clamp(36, Math.min(w * 0.122, h * 0.066), 84)
    : clamp(40, Math.min(w * 0.063, h * 0.112), 132);

const labelSize = (vp: Vp) => (vp.portrait ? 13 : clamp(13, vp.w * 0.0112, 18));

/** apps/web's Label: a small line of the chart's own text. */
const label = <Msg>(
  h: Html.H<Msg>,
  vp: Vp,
  strong: boolean,
  style: Record<string, string>,
  text: string,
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
    .children(text);

/** apps/web's Slide: one sentence on top and one chart that takes all the room above the controls. */
export const slideFrame = <Msg>(
  h: Html.H<Msg>,
  vp: Vp,
  options: {
    readonly title: string;
    readonly line?: string;
    readonly chart: Html.Element<Msg, never, Html.EventsOf<"div">, HTMLDivElement, "div">;
  },
) =>
  h.div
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
            h.span
              .class("hz-mask")
              .children(h.span.class("hz-up").style({ "--d": "120ms" }).children(options.title)),
          ),
        options.line === undefined
          ? null
          : h.div
              .class("hz-fade")
              .style({
                marginTop: `${vp.portrait ? 14 : clamp(10, vp.h * 0.02, 22)}px`,
                "--d": "320ms",
              })
              .children(h.p.class("hz-statement").children(options.line)),
      ),
      h.div
        .style({
          flex: "1",
          minHeight: "0",
          display: "flex",
          flexDirection: "column",
          marginTop: `${clamp(16, vp.h * 0.034, 40)}px`,
          padding: `0 ${vp.m}px`,
        })
        .children(options.chart),
    );

const AWAY_TIME = 2600;
const SWEEP_DELAY = 350;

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
