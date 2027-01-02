import {
  JOINED_MILESTONES,
  joinedHeight,
  joinedShares,
} from "@t3tools/client-runtime/state/wrapped-charts";
import {
  FAMILIES,
  familyColor,
  familyName,
  shownFamilies,
} from "@t3tools/client-runtime/state/wrapped-families";
import * as format from "@t3tools/client-runtime/state/wrapped-format";
import {
  bestRanking,
  familyStory,
  leadingFamily,
} from "@t3tools/client-runtime/state/wrapped-slides";
import { clamp, smoothPath, type Vp } from "@t3tools/client-runtime/state/wrapped-stage";
import type { WrappedReport, WrappedTrend } from "@t3tools/shared/wrappedReport";
import type * as Html from "effect/ui/html/Html";
import { msg, part, plural } from "gt-i18n";

import type { messagesFor } from "../../i18n/messages.ts";
import {
  counter,
  d,
  key,
  label,
  labelSize,
  logo,
  marked,
  named,
  OUT_DELAY,
  OUT_DURATION,
  type Part,
  passed,
  slideFrame,
  SWEEP_DELAY,
} from "./wrappedArt.ts";
import { slideHeadline } from "./wrappedCopy.ts";

// Port of apps/web's slides.tsx charts for the slides nothing points at.

type M = ReturnType<typeof messagesFor>;

interface SlideOptions {
  readonly report: WrappedReport;
  readonly vp: Vp;
  readonly m: M;
  readonly locale: string;
}

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const SWEEP = 2300;
const RISE = 2200;

const WITH_LOGO = { display: "inline-flex", alignItems: "baseline", gap: "0.4em" };

const modelColumn = (vp: Vp) => clamp(176, vp.w * 0.2, 320);

const barLabel = (start: string, report: WrappedReport, locale: string) =>
  report.unit === "month" ? format.shortMonth(start, locale) : format.shortDay(start, locale);

const periodName = (start: string, report: WrappedReport, locale: string) =>
  report.unit === "month" ? format.longMonth(start, locale) : format.longDay(start, locale);

/** apps/web's Axis: labels under a row of columns. Drops every other one when they would touch. */
const axis = <Msg>(
  h: Html.H<Msg>,
  vp: Vp,
  labels: ReadonlyArray<string>,
  strong?: ReadonlySet<number>,
) => {
  const room = (vp.w - vp.m * 2) / labels.length;
  const longest = Math.max(...labels.map((text) => text.length));
  const every = Math.max(1, Math.ceil((longest * labelSize(vp) * 0.6 + 6) / room));
  const near = (index: number) =>
    strong !== undefined && [...strong].some((at) => at !== index && Math.abs(at - index) < every);
  return h.div.style({ display: "flex", flex: "none", marginTop: "10px" }).children(
    ...labels.map((text, index) =>
      h.span
        .key(`${text}${index}`)
        .style({ flex: "1", minWidth: "0", display: "flex", justifyContent: "center" })
        .children(
          strong?.has(index) === true || (index % every === 0 && !near(index))
            ? label(h, vp, strong?.has(index) ?? false, {}, text)
            : null,
        ),
    ),
  );
};

/** apps/web's ChartMark: a short word or number on a chart, with a small line under it. */
const chartMark = <Msg>(
  h: Html.H<Msg>,
  vp: Vp,
  size: number,
  color: string,
  text: string,
  detail: string,
) =>
  h.span.style({ display: "flex", flexDirection: "column", gap: "3px" }).children(
    label(
      h,
      vp,
      false,
      {
        color,
        fontSize: `${size}px`,
        fontWeight: "700",
        lineHeight: "1",
        letterSpacing: "-0.045em",
      },
      text,
    ),
    label(h, vp, false, {}, detail),
  );

/** "28 prompts", the part of a headline that counts up. */
const promptsKey = <Msg>(h: Html.H<Msg>, { report, m, locale }: SlideOptions) => {
  const formatted = format.count(report.prompts, locale);
  const text = m(
    msg`${plural({ count: report.prompts }, { one: part`${{ formatted }} prompt`, other: part`${{ formatted }} prompts` })}`,
  );
  return {
    text,
    view: key(
      h,
      ...marked<Msg>(text, [
        {
          text: formatted,
          view: counter(h, { to: report.prompts, kind: "count", locale, ms: 300, dur: 1500 }),
        },
      ]),
    ),
  };
};

/* ───────────────────────── Start ───────────────────────── */

const firstPromptsSlide = <Msg>(h: Html.H<Msg>, options: SlideOptions) => {
  const { report, vp, m, locale } = options;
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
  return slideFrame(h, vp, {
    bleed: true,
    title: marked(slideHeadline(m, "start", report, locale), [promptsKey(h, options)]),
    chart: h.div.class("contents").children(
      h.div
        .attr("aria-hidden", "true")
        .attr("data-wrapped-art", "start")
        .style({
          flex: "1",
          minHeight: "0",
          display: "flex",
          alignItems: "flex-end",
          gap: vp.portrait ? "1.5px" : "2px",
          borderBottom: "4px solid var(--hg-ink)",
        })
        .children(
          ...heights.map((value, index) =>
            h.span
              .key(String(index))
              .class("hz-growy")
              .style({
                flex: "1",
                height: value === 0 ? "0" : `${Math.max(1.5, (value / most) ** 0.75 * 100)}%`,
                background: index === lineOf(since) ? "var(--hg-accent)" : "var(--hg-ink)",
                ...d(200 + Math.round((index / lines) * 420)),
              }),
          ),
        ),
      h.div
        .class("hz-fade")
        .style({
          display: "flex",
          justifyContent: "space-between",
          padding: `10px ${vp.m}px 0`,
          ...d(700),
        })
        .children(
          from === Date.parse(since)
            ? label(h, vp, true, { color: "var(--hg-accent)" }, format.shortDay(since, locale))
            : label(h, vp, false, {}, format.shortDay(from, locale)),
          label(h, vp, false, {}, format.shortDay(last, locale)),
        ),
    ),
  });
};

const startedSlide = <Msg>(h: Html.H<Msg>, options: SlideOptions) => {
  const { report, vp, m, locale } = options;
  const joined = joinedShares();
  const since = report.since!;
  const jan1 = Date.parse(`${report.year}-01-01`);
  const mine = Math.round((Date.parse(since) - jan1) / DAY_MS);
  const bars = Math.min(joined.length, Math.floor(vp.w / (vp.portrait ? 5 : 6.5)));
  const dayOf = (bar: number) => Math.round((bar / (bars - 1)) * (joined.length - 1));
  const own = Math.round((mine / (joined.length - 1)) * (bars - 1));
  const x = (day: number) => ((day + 0.5) / joined.length) * 100;
  const big = vp.portrait ? 24 : clamp(24, vp.w * 0.024, 40);
  // Labels stand to the left of their point, so one near the viewer's own mark would cover it.
  const gap = vp.portrait ? 34 : 16;
  const milestones = JOINED_MILESTONES.map((share) => ({
    share,
    day: joined.findIndex((value) => value >= share),
  })).filter(({ day, share }) => x(day) - x(mine) > gap && (!vp.portrait || share !== 0.25));
  const late = x(mine) > 55;
  const percent = format.percent(report.startedBeforePercent! / 100, locale);
  const prompts = format.count(report.prompts, locale);
  return slideFrame(h, vp, {
    bleed: true,
    title: marked(slideHeadline(m, "start", report, locale), [
      { text: percent, view: key(h, percent) },
    ]),
    line: marked(m(msg`You’ve sent ${{ prompts }} prompts since.`), [
      {
        text: prompts,
        view: h.b.children(
          counter(h, { to: report.prompts, kind: "count", locale, ms: 300, dur: 1500 }),
        ),
      },
    ]),
    chart: h.div.class("contents").children(
      h.div
        .attr("data-wrapped-art", "start")
        .style({ position: "relative", flex: "1", minHeight: "0" })
        .children(
          h.div
            .attr("aria-hidden", "true")
            .style({
              position: "absolute",
              inset: "0",
              display: "flex",
              alignItems: "flex-end",
              gap: "2px",
            })
            .children(
              ...Array.from({ length: bars }, (_, bar) =>
                h.span
                  .key(String(bar))
                  .class("wr-day")
                  .style({
                    flex: "1",
                    height:
                      bar === own
                        ? `${Math.max(48, joinedHeight(joined[dayOf(bar)]!) + 14)}%`
                        : `max(3px, ${joinedHeight(joined[dayOf(bar)]!)}%)`,
                    background:
                      bar === own
                        ? "var(--hg-accent)"
                        : bar < own
                          ? "color-mix(in srgb,var(--hg-ink) 24%,var(--hg-bg))"
                          : "var(--hg-ink)",
                    ...d(bar === own ? 200 : 420 + Math.round((bar / bars) * 1300)),
                  }),
              ),
            ),
          h.div
            .class("hz-lit")
            .style({
              position: "absolute",
              bottom: `${Math.max(48, joinedHeight(joined[mine] ?? 1) + 14)}%`,
              transform: "translateY(100%)",
              ...(late
                ? { right: `calc(${100 - x(mine)}% + 12px)` }
                : { left: `calc(${x(mine)}% + 12px)` }),
              ...d(420),
            })
            .children(
              chartMark(
                h,
                vp,
                big,
                "var(--hg-accent)",
                m(msg("You")),
                format.longDay(since, locale),
              ),
            ),
          ...milestones.map(({ share, day }) =>
            h.div
              .key(String(share))
              .class("hz-lit")
              .style({
                position: "absolute",
                right: `calc(${100 - x(day)}% + 6px)`,
                bottom: `calc(${joinedHeight(share)}% + 8px)`,
                textAlign: "right",
                ...d(620 + Math.round((day / joined.length) * 1300)),
              })
              .children(
                chartMark(
                  h,
                  vp,
                  big,
                  "var(--hg-ink)",
                  format.percent(share, locale),
                  format.shortDay(new Date(jan1 + day * DAY_MS).toISOString().slice(0, 10), locale),
                ),
              ),
          ),
        ),
      h.div
        .style({ padding: `12px ${vp.m}px 0`, flex: "none" })
        .children(label(h, vp, false, {}, m(msg("How many of today’s people were already here")))),
    ),
  });
};

/** apps/web's StartSlide: the first prompts, or how early the viewer started. */
export const startSlide = <Msg>(h: Html.H<Msg>, options: SlideOptions) =>
  options.report.startedBeforePercent === undefined
    ? firstPromptsSlide(h, options)
    : startedSlide(h, options);

/* ───────────────────────── Families ───────────────────────── */

export const familiesSlide = <Msg>(h: Html.H<Msg>, { report, vp, m, locale }: SlideOptions) => {
  const families = report.families!;
  const { first, leaders } = familyStory(families)!;
  const names = (leaders.length < 2 ? [first] : leaders.slice(0, 2)).map((family) => ({
    text: familyName(family),
    view: named(h, family, familyName(family), { dark: true }),
  }));
  const roomy = (vp.w - vp.m * 2) / families.length > 46;
  const keySize = vp.portrait ? 17 : clamp(18, vp.w * 0.0185, 32);
  return slideFrame(h, vp, {
    title: marked(slideHeadline(m, "families", report, locale), names),
    chart: h.div.class("contents").children(
      h.div
        .class("hz-fade")
        .style({
          display: "flex",
          flexWrap: "wrap",
          gap: vp.portrait ? "4px 16px" : "8px 28px",
          marginBottom: vp.portrait ? "14px" : "20px",
          ...d(420),
        })
        .children(
          ...shownFamilies(families).map((family) =>
            h.span
              .key(family)
              .style({
                display: "inline-flex",
                alignItems: "center",
                gap: "0.4em",
                fontSize: `${keySize}px`,
                color: familyColor(family, true),
              })
              .children(
                family === "other"
                  ? h.span.style({
                      width: "0.7em",
                      height: "0.7em",
                      borderRadius: "4px",
                      background: "currentColor",
                    })
                  : logo(h, family),
                label(
                  h,
                  vp,
                  true,
                  { fontSize: `${keySize}px`, letterSpacing: "-0.025em" },
                  family === "other" ? m(msg("Others")) : familyName(family),
                ),
              ),
          ),
        ),
      h.div
        .attr("data-wrapped-art", "families")
        .style({
          flex: "1",
          minHeight: "0",
          display: "flex",
          gap: vp.portrait ? "4px" : "8px",
        })
        .children(
          ...families.map(({ start, shares }, index) => {
            const lead = shares && leadingFamily(shares);
            return h.div
              .key(start)
              .class("hz-growy")
              .style({
                flex: "1",
                minWidth: "0",
                display: "flex",
                flexDirection: "column-reverse",
                gap: "3px",
                ...d(220 + index * 40),
              })
              .children(
                ...(shares
                  ? FAMILIES.filter((family) => shares[family]).map((family) =>
                      h.span
                        .key(family)
                        .style({
                          flex: `${shares[family]} 0 0`,
                          minHeight: "2px",
                          borderRadius: vp.portrait ? "4px" : "7px",
                          background: familyColor(family, true),
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "center",
                          overflow: "hidden",
                        })
                        .children(
                          roomy && family === lead && shares[family]! >= 0.16
                            ? label(
                                h,
                                vp,
                                false,
                                { color: "#14161D", fontWeight: "700" },
                                format.percent(shares[family]!, locale),
                              )
                            : null,
                        ),
                    )
                  : []),
              );
          }),
        ),
      axis(
        h,
        vp,
        families.map(({ start }) => barLabel(start, report, locale)),
      ),
    ),
  });
};

/* ───────────────────────── Main model ───────────────────────── */

export const mainModelSlide = <Msg>(h: Html.H<Msg>, { report, vp, m, locale }: SlideOptions) => {
  const { days, ranking } = report.mainModel!;
  const [top, second] = ranking;
  const rows = ranking.slice(0, vp.h < 620 ? 4 : vp.portrait ? 6 : 5);
  const first = Date.parse(days[0]!.day);
  const span = Math.round((Date.parse(days.at(-1)!.day) - first) / DAY_MS) + 1;
  const tied = second?.days === top!.days;
  const placeOf = (day: string) => Math.round((Date.parse(day) - first) / DAY_MS) / span;
  const marksOf = (name: string) =>
    days.filter((entry) => entry.model === name).map(({ day }) => placeOf(day));
  const count = format.count(top!.days, locale);
  return slideFrame(h, vp, {
    title: marked(slideHeadline(m, "mainModel", report, locale), [
      {
        text: top!.model.name,
        view: named(h, top!.model.family, top!.model.name, { long: true }),
      },
      {
        text: count,
        view: passed(h, {
          marks: marksOf(top!.model.name),
          delay: SWEEP_DELAY,
          duration: SWEEP,
          locale,
          zeros: true,
        }),
      },
    ]),
    line: tied
      ? marked(m(msg`So was ${{ model: second!.model.name }}.`), [
          { text: second!.model.name, view: h.b.children(second!.model.name) },
        ])
      : null,
    chart: h.div.class("contents").children(
      h.div
        .attr("data-wrapped-art", "mainModel")
        .style({
          flex: "1",
          minHeight: "0",
          display: "flex",
          flexDirection: "column",
          gap: `${vp.portrait ? 12 : clamp(8, vp.h * 0.016, 18)}px`,
        })
        .children(
          ...rows.map(({ model }) => {
            const color = familyColor(model.family, false);
            const size = { fontSize: `${labelSize(vp) + (vp.portrait ? 1 : 3)}px` };
            return h.div
              .key(model.name)
              .style({
                flex: "1",
                minHeight: "0",
                display: "flex",
                flexDirection: vp.portrait ? "column" : "row",
                alignItems: vp.portrait ? "stretch" : "center",
                gap: vp.portrait ? "5px" : "20px",
              })
              .children(
                h.div
                  .style({
                    display: "flex",
                    justifyContent: "space-between",
                    gap: "12px",
                    flex: "none",
                    ...(vp.portrait ? {} : { width: `${modelColumn(vp)}px` }),
                  })
                  .children(
                    label(
                      h,
                      vp,
                      true,
                      { ...WITH_LOGO, ...size },
                      logo(h, model.family, { alignSelf: "center", color }),
                      model.name,
                    ),
                    label(
                      h,
                      vp,
                      false,
                      size,
                      passed(h, {
                        marks: marksOf(model.name),
                        delay: SWEEP_DELAY,
                        duration: SWEEP,
                        locale,
                      }),
                    ),
                  ),
                h.div
                  .style({
                    position: "relative",
                    flex: "1",
                    minHeight: "0",
                    alignSelf: "stretch",
                    borderRadius: "6px",
                    overflow: "hidden",
                    background: "rgba(16,20,42,.08)",
                  })
                  .children(
                    ...days
                      .filter((entry) => entry.model === model.name)
                      .map(({ day }) => {
                        const at = Math.round((Date.parse(day) - first) / DAY_MS);
                        return h.span
                          .key(day)
                          .class("wr-day")
                          .style({
                            position: "absolute",
                            top: "0",
                            bottom: "0",
                            left: `${(at / span) * 100}%`,
                            width: `calc(${100 / span}% + 0.6px)`,
                            background: color,
                            ...d(SWEEP_DELAY + Math.round((at / span) * SWEEP)),
                          });
                      }),
                  ),
              );
          }),
        ),
      h.div
        .style({
          display: "flex",
          flex: "none",
          justifyContent: "space-between",
          marginTop: "10px",
          marginLeft: vp.portrait ? "0" : `${modelColumn(vp) + 20}px`,
        })
        .children(
          label(h, vp, false, {}, format.shortDay(days[0]!.day, locale)),
          label(h, vp, false, {}, format.shortDay(days.at(-1)!.day, locale)),
        ),
    ),
  });
};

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

export const hoursSlide = <Msg>(h: Html.H<Msg>, { report, vp, m, locale }: SlideOptions) => {
  const { prompts, busiest, quiet } = report.hours!;
  const most = Math.max(...prompts);
  const hour = (at: number) => format.formatHourLabel(at % 24, locale);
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
  const headline = slideHeadline(m, "hours", report, locale);
  const from = quiet ? hour(quiet.from) : "";
  const to = quiet ? hour(quiet.from + quiet.length) : "";
  return slideFrame(h, vp, {
    bleed: true,
    title: quiet
      ? marked(headline, [
          { text: from, view: key(h, from) },
          { text: to, view: key(h, to) },
        ])
      : marked(headline, [{ text: hour(busiest), view: key(h, hour(busiest)) }]),
    line: quiet
      ? marked(m(msg`You’re busiest at ${{ hour: hour(busiest) }}.`), [
          { text: hour(busiest), view: h.b.children(hour(busiest)) },
        ])
      : prompts.every((count) => count > 0)
        ? m(msg("There’s no time of day you don’t prompt."))
        : null,
    chart: h.div.class("contents").children(
      h.div
        .attr("data-wrapped-art", "hours")
        .style({
          position: "relative",
          flex: "1",
          minHeight: "0",
          borderBottom: "4px solid var(--hg-ink)",
        })
        .children(
          ...bands.map(([start, end]) =>
            h.div
              .key(String(start))
              .class("hz-fade")
              .style({
                position: "absolute",
                top: "0",
                bottom: "0",
                left: `${(start! / 24) * 100}%`,
                width: `${((end! - start!) / 24) * 100}%`,
                background: "rgba(194,65,12,.1)",
                ...d(520),
              }),
          ),
          h.svg
            .attr("viewBox", "0 0 1000 1000")
            .attr("preserveAspectRatio", "none")
            .attr("aria-hidden", "true")
            .class("hz-growy")
            .style({
              position: "absolute",
              inset: "0",
              width: "100%",
              height: "100%",
              ...d(180),
            })
            .children(
              h.defs.children(
                h.linearGradient
                  .attr("id", "wrapped-day")
                  .attr("x1", "0")
                  .attr("x2", "1")
                  .attr("y1", "0")
                  .attr("y2", "0")
                  .children(
                    ...SUNSET.map(([offset, color]) =>
                      h.stop.key(offset).attr("offset", offset).attr("stop-color", color),
                    ),
                  ),
              ),
              h.path.attr("d", `${curve} V1000 H0 Z`).attr("fill", "url(#wrapped-day)"),
            ),
          h.div
            .class("hz-fade")
            .style({
              position: "absolute",
              top: "0",
              bottom: "0",
              left: `${((busiest + 0.5) / 24) * 100}%`,
              ...d(760),
            })
            .children(
              h.span
                .style({
                  position: "absolute",
                  top: "0",
                  left: "50%",
                  transform: `translateX(${busiest > 20 ? "-100%" : busiest < 3 ? "0" : "-50%"})`,
                })
                .children(
                  label(
                    h,
                    vp,
                    true,
                    {
                      fontSize: `${vp.portrait ? 18 : clamp(20, vp.w * 0.019, 32)}px`,
                      fontWeight: "700",
                      lineHeight: "1",
                      letterSpacing: "-0.04em",
                    },
                    hour(busiest),
                  ),
                ),
              h.span.style({
                position: "absolute",
                top: vp.portrait ? "24px" : "34px",
                bottom: "0",
                left: "-1.5px",
                width: "3px",
                background: "var(--hg-ink)",
              }),
            ),
        ),
      h.div.style({ position: "relative", height: "28px", flex: "none" }).children(
        ...(vp.portrait ? [6, 12, 18] : [3, 6, 9, 12, 15, 18, 21]).map((at) =>
          h.span
            .key(String(at))
            .style({
              position: "absolute",
              top: "10px",
              left: `${(at / 24) * 100}%`,
              transform: "translateX(-50%)",
            })
            .children(label(h, vp, false, {}, hour(at))),
        ),
      ),
    ),
  });
};

/* ───────────────────────── Trends ───────────────────────── */

/** apps/web's PromptStacks: a day's prompts as a stack of blocks that drop in one by one. */
const promptStacks = <Msg>(
  h: Html.H<Msg>,
  { report, vp, m, locale }: SlideOptions,
  trend: WrappedTrend,
  marks: ReadonlySet<number>,
) => {
  const most = Math.max(1, Math.round(trend.bars[trend.peak]!.value!));
  // Thinner blocks than this read as a solid bar, so a block stands for more prompts.
  const room = Math.max(8, Math.floor((vp.h * 0.42) / (vp.portrait ? 8 : 8.4)));
  const each = [1, 2, 5, 10, 20, 50, 100].find((size) => most / size <= room) ?? 200;
  const rows = Math.max(1, Math.ceil(most / each));
  const last = Math.max(1, trend.bars.length - 1);
  return h.div.class("contents").children(
    h.div
      .attr("data-wrapped-art", "promptsPerDay")
      .style({
        flex: "1",
        minHeight: "0",
        display: "flex",
        gap: `${vp.portrait ? 5 : clamp(6, vp.w * 0.008, 14)}px`,
        paddingTop: vp.portrait ? "28px" : "42px",
      })
      .children(
        ...trend.bars.map(({ start, value }, column) => {
          const prompts = value === null ? 0 : Math.max(1, Math.round(value));
          const blocks = Math.ceil(prompts / each);
          const strong = marks.has(column);
          const landed = 180 + column * 85 + blocks * 16;
          return h.div
            .key(start)
            .style({ position: "relative", flex: "1", minWidth: "0" })
            .children(
              ...Array.from({ length: blocks }, (_, row) =>
                h.span
                  .key(String(row))
                  .class("wr-block")
                  .style({
                    position: "absolute",
                    left: "0",
                    right: "0",
                    bottom: `${(row / rows) * 100}%`,
                    height: `calc(${100 / rows}% - ${rows > 24 ? 2.5 : 4}px)`,
                    borderRadius: vp.portrait ? "2.5px" : "4px",
                    background: strong
                      ? "var(--hg-accent)"
                      : `color-mix(in srgb,var(--hg-ink) ${Math.round(26 + (column / last) * 34)}%,var(--hg-bg))`,
                    ...d(180 + column * 85 + row * 16),
                  }),
              ),
              value !== null && (strong || !vp.portrait)
                ? h.span
                    .class("hz-fade")
                    .style({
                      position: "absolute",
                      left: "-50%",
                      right: "-50%",
                      bottom: `calc(${(blocks / rows) * 100}% + 6px)`,
                      textAlign: "center",
                      lineHeight: "1",
                      ...d(landed + 180),
                    })
                    .children(
                      label(
                        h,
                        vp,
                        strong,
                        strong
                          ? {
                              fontSize: `${vp.portrait ? 20 : clamp(22, vp.w * 0.022, 38)}px`,
                              fontWeight: "700",
                              letterSpacing: "-0.045em",
                            }
                          : {},
                        format.count(prompts, locale),
                      ),
                    )
                : null,
            );
        }),
      ),
    axis(
      h,
      vp,
      trend.bars.map(({ start }) => barLabel(start, report, locale)),
      marks,
    ),
    h.div
      .class("hz-fade")
      .style({ marginTop: "8px", ...d(1300) })
      .children(
        label(
          h,
          vp,
          false,
          { whiteSpace: "normal" },
          each === 1
            ? m(msg("Each block is one prompt on an average day."))
            : m(
                msg`Each block is ${{ each: format.count(each, locale) }} prompts on an average day.`,
              ),
        ),
      ),
  );
};

export const promptsPerDaySlide = <Msg>(h: Html.H<Msg>, options: SlideOptions) => {
  const { report, vp, m, locale } = options;
  const trend = report.promptsPerDay!;
  const value = (index: number) => Math.max(1, Math.round(trend.bars[index]!.value!));
  const { changedFrom, latest, peak } = trend;
  const headline = slideHeadline(m, "promptsPerDay", report, locale);
  const shown = (index: number) => format.count(value(index), locale);
  return slideFrame(h, vp, {
    title:
      changedFrom === null
        ? marked(headline, [{ text: shown(peak), view: key(h, shown(peak)) }])
        : marked(headline, [
            { text: shown(changedFrom), view: key(h, shown(changedFrom)) },
            {
              text: shown(latest),
              view: key(
                h,
                counter(h, { to: value(latest), kind: "count", locale, ms: 320, dur: 1100 }),
              ),
            },
          ]),
    line:
      changedFrom === null
        ? marked(
            m(msg`That was ${{ period: periodName(trend.bars[peak]!.start, report, locale) }}.`),
            [
              {
                text: periodName(trend.bars[peak]!.start, report, locale),
                view: h.b.children(periodName(trend.bars[peak]!.start, report, locale)),
              },
            ],
          )
        : m(
            msg`${{ from: periodName(trend.bars[changedFrom]!.start, report, locale) }} to ${{ to: periodName(trend.bars[latest]!.start, report, locale) }}.`,
          ),
    chart: promptStacks(
      h,
      options,
      trend,
      new Set(changedFrom === null ? [peak] : [changedFrom, latest]),
    ),
  });
};

/* ───────────────────────── Ranking ───────────────────────── */

/** apps/web's ComparedDays: the weeks the rankings compare. */
const comparedDays = <Msg>(h: Html.H<Msg>, { report, vp, m, locale }: SlideOptions) =>
  label(
    h,
    vp,
    false,
    {},
    m(
      msg`${{ from: format.shortDay(report.comparedFrom, locale) }} to ${{ to: format.shortDay(report.comparedTo, locale) }}`,
    ),
  );

/** "Top 3%.", the place before a slide's line. */
const rankOf = <Msg>(m: M, locale: string, percent: number, countdown = false) => ({
  percent,
  locale,
  countdown,
  text: (place: Part<Msg>) =>
    marked(m(msg`Top ${{ percent: format.topPercent(percent, locale) }}.`), [
      { text: format.topPercent(percent, locale), view: place },
    ]),
});

export const rankingSlide = <Msg>(h: Html.H<Msg>, options: SlideOptions) => {
  const { report, vp, m, locale } = options;
  const best = bestRanking(report)!;
  const counted =
    best.stat === "tasksHandedOff" ||
    best.stat === "agentMinutesPerPrompt" ||
    best.stat === "busiestDay";
  const value = counted
    ? format.count(Math.round(best.value), locale)
    : format.percent(best.value, locale);
  const typical = counted
    ? format.count(Math.round(best.typical), locale)
    : format.percent(best.typical, locale);
  const mine = Math.max(1, Math.round(best.topPercent));
  const columns = vp.portrait ? 10 : 20;
  const width = columns * 10 - 2;
  // In dot widths: a dot is about half as wide on a phone.
  const youSize = vp.portrait ? 5 : 3.6;
  return slideFrame(h, vp, {
    title: marked(slideHeadline(m, "ranking", report, locale), [
      {
        text: value,
        view: key(
          h,
          counted
            ? counter(h, { to: best.value, kind: "count", locale, ms: 300, dur: 1500 })
            : value,
        ),
      },
    ]),
    rank: rankOf<Msg>(m, locale, best.topPercent, true),
    line: marked(m(msg`Typical is ${{ typical }}.`), [
      { text: typical, view: h.b.children(typical) },
    ]),
    chart: h.div.class("contents").children(
      h.svg
        .attr("role", "img")
        .attr("aria-label", m(msg("Each dot is 1% of people. The bright ones are your group.")))
        .attr("data-wrapped-art", "ranking")
        .attr("viewBox", `0 0 ${width} ${1000 / columns + youSize + 1}`)
        .attr("preserveAspectRatio", "xMinYMid meet")
        .style({ flex: "1", minHeight: "0", width: "100%" })
        .children(
          h.svgText
            .class("hz-lit")
            .attr("x", String((mine * 10 - 2) / 2))
            .attr("y", String(youSize * 0.75))
            .attr("text-anchor", mine < 2 ? "start" : "middle")
            .attr("dx", mine < 2 ? "-4" : "0")
            .attr("font-size", String(youSize))
            .attr("font-weight", "700")
            .attr("fill", "var(--hg-accent)")
            .style(d(OUT_DELAY + OUT_DURATION))
            .children(m(msg("You"))),
          ...Array.from({ length: 100 }, (_, index) => {
            const own = index < mine;
            // The count falls fast, then slows down. A dot goes out when the count passes it.
            const passedShare = (99 - index) / (100 - mine);
            const out =
              OUT_DELAY + OUT_DURATION * (1 - (1 - Math.min(passedShare, 0.9999)) ** 0.25);
            return h.g
              .key(String(index))
              .class(own ? "wr-win" : "wr-out")
              .style(own ? {} : d(out))
              .children(
                h.circle
                  .class("hz-lit")
                  .attr("cx", String((index % columns) * 10 + 4))
                  .attr("cy", String(Math.floor(index / columns) * 10 + 4 + youSize + 0.6))
                  .attr("r", "4")
                  .style(d(60 + (index % columns) * 14)),
              );
          }),
        ),
      h.div
        .style({
          display: "flex",
          justifyContent: "space-between",
          marginTop: "12px",
          gap: "16px",
        })
        .children(label(h, vp, false, {}, m(msg("Everyone in T3 Code"))), comparedDays(h, options)),
    ),
  });
};

export { comparedDays, rankOf, RISE, SWEEP, HOUR_MS, modelColumn, WITH_LOGO };
export type { SlideOptions };
