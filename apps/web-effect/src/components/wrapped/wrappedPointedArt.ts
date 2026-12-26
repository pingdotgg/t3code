import { handoffFlow } from "@t3tools/client-runtime/state/wrapped-charts";
import {
  CITY_DONE,
  type City,
  layCity,
  paintCity,
  RECORD_AT,
  towerAt,
} from "@t3tools/client-runtime/state/wrapped-city";
import { familyColor, familyName } from "@t3tools/client-runtime/state/wrapped-families";
import * as format from "@t3tools/client-runtime/state/wrapped-format";
import {
  machineAspect,
  machineCells,
  machineShape,
  TOWER_BUTTON,
} from "@t3tools/client-runtime/state/wrapped-machine-art";
import { measure } from "@t3tools/client-runtime/state/wrapped-scene";
import { machinesStory } from "@t3tools/client-runtime/state/wrapped-slides";
import {
  clamp,
  prefersReducedMotion,
  transportBottom,
  type Vp,
} from "@t3tools/client-runtime/state/wrapped-stage";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import type { WrappedFamily } from "@t3tools/contracts/wrapped";
import type { WrappedReport } from "@t3tools/shared/wrappedReport";
import type { WrappedMachine } from "@t3tools/shared/wrappedMachines";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Mount from "effect/ui/Mount";
import type * as Html from "effect/ui/html/Html";
import { msg, part, plural } from "gt-i18n";

import {
  counter,
  d,
  key,
  label,
  labelSize,
  logo,
  marked,
  named,
  passed,
  slideFrame,
  SWEEP_DELAY,
  tagSize,
} from "./wrappedArt.ts";
import { slideHeadline, titleSlide } from "./wrappedCopy.ts";
import {
  comparedDays,
  HOUR_MS,
  modelColumn,
  rankOf,
  RISE,
  type SlideOptions,
  SWEEP,
  WITH_LOGO,
} from "./wrappedSlideArt.ts";

// Port of apps/web's slides.tsx for the slides a pointer reads, and those that measure their room.

interface PointOptions<Msg> extends SlideOptions {
  /** The row or band under the pointer. */
  readonly point: string | null;
  readonly onPoint: (point: string | null) => Msg;
}

const onlyMouse =
  <Msg>(send: () => Msg) =>
  ({ pointerType }: { readonly pointerType: string }) =>
    pointerType === "mouse" ? send() : undefined;

/* ───────────────────────── Spend ───────────────────────── */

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

type Attrs = Record<string, string>;

/** apps/web's CashStack: a stack of engraved notes with a folded bank strap. */
const cashStack = <Msg>(h: Html.H<Msg>, id: string, layers: number, muted: boolean) => {
  const step = 5;
  const faceH = 74;
  const pad = 4;
  const stackH = layers * step;
  const totalH = faceH + stackH + pad * 2;
  const line = muted ? BILL_ART.restLine : BILL_ART.line;
  const ink = muted ? BILL_ART.restInk : BILL_ART.ink;
  const sealFill = muted ? BILL_ART.restSealFill : BILL_ART.sealFill;
  const paperLight = muted ? BILL_ART.restPaperLight : BILL_ART.paperLight;
  const showBand = !muted && layers >= 6;
  const [paperGrad, leafGrad, bandGrad] = [
    `bill-paper-${id}`,
    `bill-leaf-${id}`,
    `bill-band-${id}`,
  ];
  const rect = (attrs: Attrs) => h.rect.attrs(attrs);
  const dollar = (x: number, y: number, size: number, fill: string) =>
    h.svgText
      .attrs({
        x: String(x),
        y: String(y),
        "text-anchor": "middle",
        fill,
        "font-size": String(size),
        "font-weight": "800",
        "font-family": "ui-sans-serif, system-ui, sans-serif",
      })
      .children("$");
  const gradient = (
    id: string,
    x2: string,
    y2: string,
    stops: ReadonlyArray<readonly [string, string]>,
  ) =>
    h.linearGradient
      .attrs({ id, x1: "0%", y1: "0%", x2, y2 })
      .children(
        ...stops.map(([offset, color]) =>
          h.stop.key(offset).attr("offset", offset).attr("stop-color", color),
        ),
      );
  return h.svg
    .attr("viewBox", `0 0 220 ${totalH}`)
    .attr("aria-hidden", "true")
    .style({ display: "block", width: "100%", maxWidth: "248px", height: "auto" })
    .children(
      h.defs.children(
        gradient(paperGrad, "100%", "100%", [
          ["0%", paperLight],
          ["55%", muted ? BILL_ART.restPaperMid : BILL_ART.paperMid],
          ["100%", muted ? BILL_ART.restPaperDark : BILL_ART.paperDark],
        ]),
        gradient(leafGrad, "100%", "0%", [
          ["0%", muted ? BILL_ART.restLeafShade : BILL_ART.leafShade],
          ["18%", muted ? BILL_ART.restLeafLight : BILL_ART.leafLight],
          ["82%", muted ? BILL_ART.restLeafMid : BILL_ART.leafMid],
          ["100%", muted ? BILL_ART.restLeafShade : BILL_ART.leafShade],
        ]),
        gradient(bandGrad, "0%", "100%", [
          ["0%", BILL_ART.bandFront],
          ["100%", BILL_ART.bandFrontShade],
        ]),
      ),
      ...Array.from({ length: layers }, (_, index) =>
        rect({
          x: String(6 + BILL_JITTER[index % BILL_JITTER.length]!),
          y: String(pad + stackH - index * step),
          width: "208",
          height: String(faceH),
          rx: "7",
          fill: `url(#${leafGrad})`,
          stroke: line,
          "stroke-width": "1.05",
          "stroke-opacity": "0.88",
        }).key(`leaf${index}`),
      ),
      h.g.attr("transform", `translate(0, ${pad})`).children(
        rect({
          x: "6",
          y: "0",
          width: "208",
          height: String(faceH),
          rx: "7",
          fill: `url(#${paperGrad})`,
          stroke: line,
          "stroke-width": "1.6",
        }),
        rect({
          x: "12",
          y: "6",
          width: "196",
          height: String(faceH - 12),
          rx: "4",
          fill: "none",
          stroke: ink,
          "stroke-width": "1.4",
          "stroke-opacity": "0.72",
        }),
        rect({
          x: "15.5",
          y: "9.5",
          width: "189",
          height: String(faceH - 19),
          rx: "2.5",
          fill: "none",
          stroke: ink,
          "stroke-width": "0.75",
          "stroke-opacity": "0.42",
        }),
        ...[22, 27, 32, 37, 42, 47, 52].map((ly) =>
          h.line.key(`l${ly}`).attrs({
            x1: "28",
            y1: String(ly),
            x2: "192",
            y2: String(ly),
            stroke: ink,
            "stroke-width": "0.55",
            "stroke-opacity": "0.14",
          }),
        ),
        ...[
          [24, 18],
          [196, 18],
          [24, faceH - 18],
          [196, faceH - 18],
        ].map(([cx, cy]) =>
          h.g.key(`${cx}-${cy}`).children(
            h.ellipse.attrs({
              cx: String(cx),
              cy: String(cy),
              rx: "8.5",
              ry: "6",
              fill: paperLight,
              stroke: ink,
              "stroke-width": "1",
              "stroke-opacity": "0.65",
            }),
            dollar(cx!, cy! + 3.4, 9.5, ink),
          ),
        ),
        h.circle.attrs({
          cx: "54",
          cy: String(faceH / 2),
          r: "9",
          fill: "none",
          stroke: ink,
          "stroke-width": "1",
          "stroke-dasharray": "2 1.5",
          "stroke-opacity": "0.45",
        }),
        h.circle.attrs({
          cx: "54",
          cy: String(faceH / 2),
          r: "4.5",
          fill: "none",
          stroke: ink,
          "stroke-width": "0.9",
          "stroke-opacity": "0.45",
        }),
        h.line.attrs({
          x1: "150",
          y1: "23",
          x2: "178",
          y2: "23",
          stroke: ink,
          "stroke-width": "1.6",
          "stroke-linecap": "round",
          "stroke-opacity": "0.32",
        }),
        h.circle.attrs({
          cx: "164",
          cy: "43",
          r: "7.5",
          fill: "none",
          stroke: ink,
          "stroke-width": "1",
          "stroke-opacity": "0.42",
        }),
        h.ellipse.attrs({
          cx: "110",
          cy: String(faceH / 2),
          rx: "22",
          ry: "18",
          fill: paperLight,
          stroke: ink,
          "stroke-width": "1.2",
          "stroke-opacity": "0.6",
        }),
        h.ellipse.attrs({
          cx: "110",
          cy: String(faceH / 2),
          rx: "17",
          ry: "13.5",
          fill: sealFill,
        }),
        dollar(110, faceH / 2 + 6, 18, BILL_ART.sealInk),
      ),
      showBand
        ? h.g.children(
            rect({
              x: "89",
              y: String(pad),
              width: "42",
              height: String(faceH + stackH),
              rx: "2",
              fill: BILL_ART.bandShadow,
            }),
            rect({
              x: "92",
              y: String(pad - 0.5),
              width: "36",
              height: String(faceH + 0.5),
              rx: "1.5",
              fill: BILL_ART.bandTop,
              stroke: BILL_ART.bandEdge,
              "stroke-width": "1.1",
            }),
            rect({
              x: "92",
              y: String(pad + faceH),
              width: "36",
              height: String(stackH + 0.5),
              rx: "1",
              fill: `url(#${bandGrad})`,
              stroke: BILL_ART.bandEdge,
              "stroke-width": "1.1",
            }),
            h.line.attrs({
              x1: "92.5",
              y1: String(pad + faceH),
              x2: "127.5",
              y2: String(pad + faceH),
              stroke: BILL_ART.bandEdge,
              "stroke-width": "1.3",
            }),
            ...[97, 123].map((x) =>
              h.line.key(`s${x}`).attrs({
                x1: String(x),
                y1: String(pad + 1),
                x2: String(x),
                y2: String(pad + faceH + stackH - 1),
                stroke: BILL_ART.bandEdge,
                "stroke-width": "0.9",
                "stroke-opacity": "0.55",
              }),
            ),
            dollar(110, pad + faceH / 2 + 6, 16, BILL_ART.ink),
          )
        : null,
    );
};

export const spendSlide = <Msg>(h: Html.H<Msg>, { report, vp, m, locale }: SlideOptions) => {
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
            label: m(msg("The rest")),
            usd: spend.restUsd,
            share: spend.restUsd / Math.max(1, spend.totalUsd),
          },
        ]
      : []),
  ];
  const maxUsd = Math.max(1, ...columns.map((column) => column.usd));
  const maxLayers = vp.portrait ? 18 : 26;
  const periodLabel =
    spend.until > spend.since
      ? format.longDays(spend.since, spend.until, locale)
      : format.longDay(spend.since, locale);
  const total = format.dollars(Math.round(spend.totalUsd), locale);
  const peak = spend.peakDay
    ? {
        usd: format.dollars(spend.peakDay.usd, locale),
        day: format.longDay(spend.peakDay.day, locale),
      }
    : null;
  const bold = (text: string) => ({ text, view: h.b.children(text) });
  const line =
    spend.contrast && peak
      ? marked(
          m(
            msg`You prompted ${{ promptFamily: familyName(spend.contrast.promptFamily) }} most, but ${{ spendFamily: familyName(spend.contrast.spendFamily) }} was ${{ share: format.percent(spend.contrast.spendShare, locale) }} of the spend. Peak day: ${{ usd: peak.usd }} on ${{ day: peak.day }}.`,
          ),
          [bold(peak.usd)],
        )
      : peak
        ? marked(
            m(
              msg`${{ period: periodLabel }} at API prices. Peak day: ${{ usd: peak.usd }} on ${{ day: peak.day }}.`,
            ),
            [bold(peak.usd)],
          )
        : m(msg`${{ period: periodLabel }}, at API prices. Not what you paid.`);
  const name = (column: (typeof columns)[number], size: string, index: number, gap: string) =>
    h.div
      .key(column.key)
      .class("hz-fade")
      .style({
        display: "flex",
        alignItems: "center",
        gap,
        fontSize: size,
        fontWeight: "600",
        color: "var(--hg-ink)",
        whiteSpace: "nowrap",
        overflow: "hidden",
        textOverflow: "ellipsis",
        minWidth: "0",
        ...(vp.portrait ? { paddingTop: "8px" } : {}),
        ...d(420 + index * 70),
      })
      .children(
        column.family && column.family !== "other"
          ? h.span
              .style({ color: "var(--hg-accent)", display: "inline-flex", flexShrink: "0" })
              .children(logo(h, column.family))
          : null,
        h.span.style({ overflow: "hidden", textOverflow: "ellipsis" }).children(column.label),
        h.span
          .style({ color: "var(--hg-dim)", fontWeight: "500", flexShrink: "0" })
          .children(format.percent(column.share, locale)),
      );
  const amount = (column: (typeof columns)[number], index: number) =>
    h.div
      .class("hz-fade")
      .style({
        marginBottom: vp.portrait ? "6px" : "10px",
        fontSize: `${vp.portrait ? 22 : clamp(22, vp.w * 0.024, 38)}px`,
        fontWeight: "700",
        letterSpacing: "-0.045em",
        lineHeight: "1.05",
        fontVariantNumeric: "tabular-nums",
        color: column.family === null ? "var(--hg-dim)" : "var(--hg-ink)",
        ...d(340 + index * 90),
      })
      .children(format.dollars(column.usd, locale));
  const stack = (column: (typeof columns)[number], index: number) =>
    h.div
      .class("hz-growy")
      .style({
        width: "100%",
        ...(vp.portrait
          ? { borderBottom: "2px solid rgba(247,243,232,.2)", paddingBottom: "2px" }
          : {}),
        ...d(180 + index * 90),
      })
      .children(
        cashStack(
          h,
          String(index),
          Math.max(3, Math.round((column.usd / maxUsd) * maxLayers)),
          column.family === null,
        ),
      );
  const wideGap = `${clamp(18, vp.w * 0.026, 36)}px`;
  return slideFrame(h, vp, {
    title: marked(slideHeadline(m, "spend", report, locale), [
      {
        text: total,
        view: key(h, counter(h, { to: Math.round(spend.totalUsd), kind: "dollars", locale })),
      },
    ]),
    line,
    chart: h.div
      .attr("data-wrapped-art", "spend")
      .style({
        flex: "1",
        minHeight: "0",
        display: "flex",
        flexDirection: "column",
        ...(vp.portrait ? { justifyContent: "flex-end" } : {}),
      })
      .children(
        ...(vp.portrait
          ? [
              h.div
                .style({
                  display: "grid",
                  gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
                  gap: "24px 16px",
                  alignItems: "end",
                })
                .children(
                  ...columns.map((column, index) =>
                    h.div
                      .key(column.key)
                      .style({
                        display: "flex",
                        flexDirection: "column",
                        justifyContent: "flex-end",
                        minWidth: "0",
                      })
                      .children(
                        amount(column, index),
                        stack(column, index),
                        name(column, "13px", index, "0.35em"),
                      ),
                  ),
                ),
            ]
          : [
              h.div
                .style({
                  flex: "1",
                  minHeight: "0",
                  display: "grid",
                  gridTemplateColumns: `repeat(${columns.length}, minmax(0, 1fr))`,
                  gap: wideGap,
                  alignItems: "end",
                  borderBottom: "2px solid rgba(247,243,232,.2)",
                  paddingBottom: "2px",
                })
                .children(
                  ...columns.map((column, index) =>
                    h.div
                      .key(column.key)
                      .style({
                        display: "flex",
                        flexDirection: "column",
                        alignItems: "flex-start",
                        justifyContent: "flex-end",
                        minWidth: "0",
                      })
                      .children(amount(column, index), stack(column, index)),
                  ),
                ),
              h.div
                .style({
                  display: "grid",
                  gridTemplateColumns: `repeat(${columns.length}, minmax(0, 1fr))`,
                  gap: wideGap,
                  paddingTop: "14px",
                })
                .children(
                  ...columns.map((column, index) =>
                    name(column, `${clamp(14, vp.w * 0.013, 20)}px`, index, "0.4em"),
                  ),
                ),
            ]),
      ),
  });
};

/* ───────────────────────── Machines ───────────────────────── */

/** apps/web's MachineArt: a computer whose screen lights up from the bottom. */
const machineArt = <Msg>(
  h: Html.H<Msg>,
  kind: EnvironmentMachineKind,
  lit: number,
  height: number,
  delay: number,
) => {
  const { width, height: tall, screen, body, button } = machineShape(kind);
  return h.svg
    .attr("viewBox", `0 0 ${width} ${tall}`)
    .attr("height", String(height))
    .attr("width", String((height * width) / tall))
    .attr("aria-hidden", "true")
    .style({ flex: "none", maxWidth: "100%" })
    .children(
      h.path.attr("d", body).attr("fill", "var(--hg-ink)"),
      h.rect.attrs({
        x: String(screen.x),
        y: String(screen.y),
        width: String(screen.width),
        height: String(screen.height),
        rx: "3",
        fill: "var(--hg-bg)",
      }),
      ...machineCells(kind, lit).map((cell, index) => {
        const rect = h.rect.key(String(index)).attrs({
          x: String(cell.x),
          y: String(cell.y),
          width: String(cell.width),
          height: String(cell.height),
          rx: "1.5",
        });
        return cell.lit
          ? rect
              .class("hz-lit")
              .attr("fill", "var(--hg-accent)")
              .style(d(delay + cell.row * 60))
          : rect.attr("fill", "var(--hg-ink)").attr("opacity", "0.16");
      }),
      button
        ? h.circle.attrs({
            cx: String(TOWER_BUTTON.cx),
            cy: String(TOWER_BUTTON.cy),
            r: String(TOWER_BUTTON.r),
            fill: "var(--hg-bg)",
          })
        : null,
    );
};

const MOST_MACHINES = 4;
/** A machine's size shows its spend, but never so small that its screen cannot be read. */
const LEAST_SCALE = 0.55;
/** The three lines beside a machine on a phone. */
const LEAST_ROW = 62;

/** The height the machines have, which only the browser knows once the sentence has wrapped. */
export const MeasureWrappedRoom = Mount.makeStream(
  "MeasureWrappedRoom",
  { args: {} },
  (node: HTMLElement) =>
    Stream.callback<number>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const read = () => Queue.offerUnsafe(queue, node.clientHeight);
          read();
          const observer = new ResizeObserver(read);
          observer.observe(node);
          return () => observer.disconnect();
        }),
        (cleanup) => Effect.sync(cleanup),
      ),
    ),
);

export const machinesSlide = <Msg>(
  h: Html.H<Msg>,
  options: SlideOptions & { readonly room: number; readonly onRoom: (room: number) => Msg },
) => {
  const { report, vp, m, locale, room } = options;
  const machines = report.machines!;
  const spend = report.spend!;
  const story = machinesStory(report);
  const { list } = machines;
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
  const usd = format.dollars(machines.usd, locale);
  const headline = slideHeadline(m, "machines", report, locale);
  const title =
    story === "share"
      ? marked(headline, [
          {
            text: usd,
            view: key(h, counter(h, { to: machines.usd, kind: "dollars", locale })),
          },
          {
            text: format.percent(machines.t3Usd / machines.usd, locale),
            view: key(h, format.percent(machines.t3Usd / machines.usd, locale)),
          },
        ])
      : story === "atLeast"
        ? marked(headline, [
            {
              text: usd,
              view: key(h, counter(h, { to: machines.usd, kind: "dollars", locale })),
            },
          ])
        : story === "place"
          ? marked(headline, [
              {
                text: format.beatPercent(spend.topPercent!, locale),
                view: key(h, format.beatPercent(spend.topPercent!, locale)),
              },
            ])
          : marked(headline, [{ text: list[0]!.label, view: key(h, list[0]!.label) }]);
  const first = format.dollars(list[0]!.usd, locale);
  const recent = format.dollars(spend.recentUsd, locale);
  return slideFrame(h, vp, {
    title,
    ...(machines.countsOtherTools && spend.topPercent !== undefined
      ? { rank: rankOf<Msg>(m, locale, spend.topPercent) }
      : {}),
    line:
      story === "most"
        ? marked(m(msg`${{ usd: first }} of your ${{ total: usd }} in T3 Code.`), [
            { text: first, view: h.b.children(first) },
          ])
        : marked(m(msg`You spent ${{ usd: recent }} in T3 Code in the last 30 days.`), [
            { text: recent, view: h.b.children(recent) },
          ]),
    chart: h.div.class("contents").children(
      h.div
        .attr("data-wrapped-art", "machines")
        .style({
          flex: "1",
          minHeight: "0",
          display: "flex",
          flexDirection: vp.portrait ? "column" : "row",
          alignItems: vp.portrait ? "stretch" : "flex-end",
          justifyContent: vp.portrait ? "space-evenly" : alone ? "flex-start" : "center",
          gap: `${gap}px`,
        })
        .onMount(MeasureWrappedRoom({}).pipe(Mount.map(options.onRoom)))
        .children(
          ...scaled.map((machine, index) => {
            const side = vp.portrait ? !alone : alone;
            return h.div
              .key(machine.id)
              .class("hz-fade")
              .style({
                display: "flex",
                flexDirection: side ? "row" : "column",
                alignItems: "center",
                gap: `${side ? (vp.portrait ? 20 : gap) : 14}px`,
                minWidth: "0",
                ...d(200 + index * 110),
              })
              .children(
                h.div
                  .style({
                    flex: "none",
                    display: "flex",
                    justifyContent: "center",
                    ...(vp.portrait && !alone ? { width: `${vp.w * 0.42}px` } : {}),
                  })
                  .children(
                    machineArt(
                      h,
                      machine.kind,
                      machine.t3Usd / machine.usd,
                      Math.max(0, tallest) * machine.scale,
                      420 + index * 110,
                    ),
                  ),
                h.div
                  .style({
                    minWidth: "0",
                    textAlign: side ? "left" : "center",
                    fontWeight: "600",
                    lineHeight: "1.2",
                    fontSize: `${clamp(14, vp.w * 0.0125, 19)}px`,
                  })
                  .children(
                    h.div
                      .style({
                        color: "var(--hg-dim)",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                        ...(side ? {} : { maxWidth: `${clamp(140, vp.w * 0.2, 300)}px` }),
                      })
                      .children(
                        machine.id === "others"
                          ? m(msg`${{ count: format.count(machine.count, locale) }} more machines`)
                          : machine.label,
                      ),
                    h.div
                      .style({
                        fontSize: `${alone ? clamp(40, vp.w * 0.05, 84) : clamp(24, vp.w * 0.026, 42)}px`,
                        fontWeight: "700",
                        letterSpacing: "-0.045em",
                        fontVariantNumeric: "tabular-nums",
                      })
                      .children(format.dollars(machine.usd, locale)),
                    !machines.countsOtherTools || (machine.countsOtherTools && !machine.isComplete)
                      ? null
                      : h.div
                          .style({ color: "var(--hg-accent)" })
                          .children(
                            machine.countsOtherTools
                              ? m(
                                  msg`${{ share: format.percent(machine.t3Usd / machine.usd, locale) }} in T3 Code`,
                                )
                              : m(msg("T3 Code only")),
                          ),
                  ),
              );
          }),
        ),
      h.div
        .style({ flex: "none", paddingTop: `${clamp(12, vp.h * 0.022, 22)}px` })
        .children(
          label(
            h,
            vp,
            false,
            { whiteSpace: "normal" },
            m(
              msg`At API prices since ${{ day: format.longDay(spend.since, locale) }}, not what you paid.`,
            ),
            spend.topPercent === undefined
              ? null
              : ` ${m(msg("The ranking only compares what people spent in T3 Code."))}`,
          ),
        ),
    ),
  });
};

/* ───────────────────────── Launches ───────────────────────── */

const LAUNCH_TICKS = [
  [1, "hour"],
  [24, "day"],
  [24 * 7, "week"],
  [24 * 30, "month"],
] as const;

/** Every new model leaves the launch line at once and stops where the person first tried it. */
export const launchesSlide = <Msg>(h: Html.H<Msg>, options: PointOptions<Msg>) => {
  const { report, vp, m, locale, onPoint } = options;
  const pointed = options.point === null ? null : Number(options.point);
  const { h: height, portrait } = vp;
  const rows = report
    .launches!.slice(0, height < 620 ? 5 : 8)
    .map((launch) => ({ ...launch, hours: (launch.triedAt - launch.launchedAt) / HOUR_MS }));
  const quickest = rows[0]!;
  const most = Math.max(36, rows.at(-1)!.hours);
  // The first hours and the later weeks both need room, so the axis is logarithmic.
  const place = (hours: number) => Math.log1p(hours) / Math.log1p(most);
  const waited = (hours: number) =>
    hours <= 1
      ? m(msg("under an hour"))
      : hours < 48
        ? format.unit(Math.round(hours), "hour", locale)
        : format.unit(Math.round(hours / 24), "day", locale);
  const size = { fontSize: `${labelSize(vp) + (portrait ? 1 : 3)}px` };
  const thick = portrait ? clamp(18, height * 0.031, 34) : clamp(20, height * 0.05, 54);
  const track = portrait ? "100%" : "calc(100% - 9em)";
  const headline = slideHeadline(m, "launches", report, locale);
  const name = named(h, quickest.model.family, quickest.model.name, {
    color: "var(--hg-ink)",
    long: true,
  });
  const within = m(msg("within the hour"));
  return slideFrame(h, vp, {
    title:
      quickest.hours <= 1
        ? marked(headline, [
            { text: quickest.model.name, view: name },
            { text: within, view: key(h, within) },
          ])
        : marked(headline, [
            { text: waited(quickest.hours), view: key(h, waited(quickest.hours)) },
            { text: quickest.model.name, view: name },
          ]),
    chart: h.div.class("contents").children(
      h.div
        .attr("data-wrapped-art", "launches")
        .style({ flex: "1", minHeight: "0", display: "flex", flexDirection: "column", ...size })
        .on("pointerleave", onPoint(null))
        .children(
          ...rows.map(({ model, hours, triedAt }, index) => {
            const end = place(hours);
            const stop = label(
              h,
              vp,
              true,
              size,
              h.span
                .class("hz-lit")
                .style(d(SWEEP_DELAY + end * SWEEP))
                .children(
                  pointed === index
                    ? new Intl.DateTimeFormat(locale, {
                        month: "short",
                        day: "numeric",
                        hour: "numeric",
                        minute: "2-digit",
                      }).format(triedAt)
                    : waited(hours),
                ),
            );
            return h.div
              .key(model.name)
              .attr("data-wrapped-row", String(index))
              .style({
                flex: "1",
                minHeight: "0",
                maxHeight: portrait ? "86px" : "96px",
                display: "flex",
                flexDirection: portrait ? "column" : "row",
                ...(portrait ? { justifyContent: "center" } : {}),
                alignItems: portrait ? "stretch" : "center",
                gap: portrait ? "5px" : "20px",
                opacity: pointed === null || pointed === index ? "1" : "0.3",
                transition: "opacity 160ms ease",
              })
              .on(
                "pointerenter",
                onlyMouse(() => onPoint(String(index))),
              )
              .on("click", onPoint(String(index)))
              .children(
                h.div
                  .style({
                    flex: "none",
                    display: "flex",
                    justifyContent: "space-between",
                    ...(portrait ? {} : { width: `${modelColumn(vp) * 0.8}px` }),
                  })
                  .children(label(h, vp, true, size, model.name), portrait ? stop : null),
                h.div
                  .style({
                    position: "relative",
                    flex: portrait ? "none" : "1",
                    height: `${thick}px`,
                  })
                  .children(
                    h.div.style({ position: "absolute", inset: "0", width: track }).children(
                      h.div
                        .style({
                          width: `max(${thick}px, ${end * 100}%)`,
                          height: "100%",
                          overflow: "hidden",
                          borderRadius: `${thick * 0.2}px`,
                        })
                        .children(
                          h.div
                            .class("wr-sweep")
                            .style({
                              height: "100%",
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "flex-end",
                              paddingRight: `${thick * 0.2}px`,
                              boxSizing: "border-box",
                              borderRadius: `${thick * 0.2}px`,
                              background: index === 0 ? "var(--hg-accent)" : "var(--hg-ink)",
                              color: index === 0 ? "#FFFFFF" : familyColor(model.family, true),
                              animationDuration: `${Math.round(end * SWEEP)}ms`,
                              ...d(SWEEP_DELAY),
                            })
                            .children(
                              logo(h, model.family, {
                                width: `${thick * 0.6}px`,
                                height: `${thick * 0.6}px`,
                              }),
                            ),
                        ),
                      portrait
                        ? null
                        : h.span
                            .style({
                              position: "absolute",
                              left: `calc(max(${thick}px, ${end * 100}%) + 12px)`,
                              top: "50%",
                              transform: "translateY(-50%)",
                            })
                            .children(stop),
                    ),
                  ),
              );
          }),
        ),
      h.div
        .style({
          position: "relative",
          flex: "none",
          height: "1.3em",
          marginTop: "10px",
          marginLeft: portrait ? "0" : `${modelColumn(vp) * 0.8 + 20}px`,
          fontSize: `${labelSize(vp)}px`,
        })
        .children(
          h.div.style({ position: "absolute", inset: "0", width: track }).children(
            h.span
              .style({ position: "absolute", left: "0" })
              .children(label(h, vp, false, {}, m(msg("Launch")))),
            ...LAUNCH_TICKS.filter(([hours]) => hours <= most && (hours > 1 || !portrait)).map(
              ([hours, unit]) =>
                h.span
                  .key(unit)
                  .style({
                    position: "absolute",
                    left: `${place(hours) * 100}%`,
                    transform: `translateX(${place(hours) > 0.94 ? "-100%" : "-50%"})`,
                  })
                  .children(label(h, vp, false, {}, format.unit(1, unit, locale))),
            ),
          ),
        ),
    ),
  });
};

/* ───────────────────────── Handoffs ───────────────────────── */

export const handoffsSlide = <Msg>(
  h: Html.H<Msg>,
  options: PointOptions<Msg> & { readonly counted: boolean },
) => {
  const { report, vp, m, locale, point: pointed, onPoint } = options;
  const pairs = report.handoffs!;
  const most = pairs[0]!;
  const [from, to] = [format.nickname(most.from.name), format.nickname(most.to.name)];
  const [giver, taker] = from === to ? [most.from.name, most.to.name] : [from, to];
  const { left, right, ribbons } = handoffFlow(pairs, vp.portrait);
  const shown = ribbons.find(({ key: ribbon }) => ribbon === pointed);
  const topLit = shown === undefined || shown.main;
  const spoken = (name: string) => (vp.portrait ? format.nickname(name) : name);
  const names = (side: typeof left, align: "left" | "right") =>
    side.map((node, index) =>
      h.div
        .key(`${align}:${node.name}`)
        .class("hz-lit")
        .style({
          position: "absolute",
          pointerEvents: "none",
          ...(node.height < 110
            ? { top: `${(node.y + node.height / 2) / 10}%`, transform: "translateY(-50%)" }
            : { top: `calc(${node.y / 10}% + ${vp.portrait ? 7 : 11}px)` }),
          [align]: vp.portrait ? "10px" : "18px",
          display: "flex",
          flexDirection: vp.portrait ? "column" : "row",
          alignItems: vp.portrait ? (align === "left" ? "flex-start" : "flex-end") : "baseline",
          gap: vp.portrait ? "0" : "10px",
          ...d(520 + index * 60),
        })
        .children(
          label(
            h,
            vp,
            true,
            {
              ...WITH_LOGO,
              fontSize: `${vp.portrait ? 13.5 : labelSize(vp) + 5}px`,
              fontWeight: "700",
              letterSpacing: "-0.03em",
              ...(index === 0 && topLit ? { color: "#14161D" } : {}),
              transition: "color 180ms ease",
            },
            logo(h, node.family, { alignSelf: "center" }),
            node.name,
          ),
          vp.portrait
            ? null
            : label(
                h,
                vp,
                false,
                index === 0 && topLit ? { color: "rgba(20,22,29,.72)" } : {},
                format.count(node.tasks, locale),
              ),
        ),
    );
  const tasks = format.count(most.tasks, locale);
  const line = shown
    ? marked(
        m(
          msg`${{ from: spoken(shown.pair.from.name) }} gave ${{ to: spoken(shown.pair.to.name) }} ${plural({ count: shown.pair.tasks }, { one: part`${{ tasks: format.count(shown.pair.tasks, locale) }} task`, other: part`${{ tasks: format.count(shown.pair.tasks, locale) }} tasks` })}.`,
        ),
        [
          {
            text: format.count(shown.pair.tasks, locale),
            view: h.b.children(format.count(shown.pair.tasks, locale)),
          },
        ],
      )
    : marked(m(msg`${{ giver }} gave it ${{ tasks }} tasks.`), [
        {
          text: tasks,
          view: h.b.children(
            // Its number counts up only the first time.
            options.counted
              ? tasks
              : counter(h, { to: most.tasks, kind: "count", locale, ms: 300, dur: 1500 }),
          ),
        },
      ]);
  return slideFrame(h, vp, {
    title: marked(slideHeadline(m, "handoffs", report, locale), [
      { text: taker, view: named(h, most.to.family, taker, { color: "inherit", long: true }) },
      { text: giver, view: named(h, most.from.family, giver, { dark: true, long: true }) },
    ]),
    line,
    chart: h.div
      .attr("role", "img")
      .attr("data-wrapped-art", "handoffs")
      .attr(
        "aria-label",
        [
          m(msg("Tasks each model handed to another")),
          ...pairs.map(
            (pair) => `${pair.from.name} → ${pair.to.name}: ${format.count(pair.tasks, locale)}`,
          ),
        ].join(", "),
      )
      .style({
        position: "relative",
        flex: "1",
        minHeight: "0",
        overflow: "hidden",
        borderRadius: vp.portrait ? "8px" : "12px",
      })
      .children(
        h.svg
          .attr("viewBox", "0 0 1000 1000")
          .attr("preserveAspectRatio", "none")
          .class("wr-reveal")
          .style({
            position: "absolute",
            inset: "0",
            width: "100%",
            height: "100%",
            ...d(180),
          })
          .children(
            ...ribbons.map((ribbon) =>
              h.path
                .key(ribbon.key)
                .attr("d", ribbon.path)
                .attr("data-thread", ribbon.key)
                .attr("fill", ribbon.color)
                .attr(
                  "fill-opacity",
                  String(shown ? (shown.key === ribbon.key ? 1 : 0.14) : ribbon.main ? 1 : 0.34),
                )
                .style({ transition: "fill-opacity 180ms ease", cursor: "pointer" })
                .on(
                  "pointerenter",
                  onlyMouse(() => onPoint(ribbon.key)),
                )
                .on(
                  "pointerleave",
                  onlyMouse(() => onPoint(null)),
                )
                // A tap on the band already shown takes it away; a mouse points at it again.
                .on("click", ({ pointerType }) =>
                  onPoint(pointed === ribbon.key && pointerType !== "mouse" ? null : ribbon.key),
                ),
            ),
          ),
        ...names(left, "left"),
        ...names(right, "right"),
      ),
  });
};

/* ───────────────────────── Agents at once ───────────────────────── */

/** The minutes up to the peak play out: agents start one by one until all of them run. */
export const agentsSlide = <Msg>(h: Html.H<Msg>, options: PointOptions<Msg>) => {
  const { report, vp, m, locale, onPoint } = options;
  const pointed = options.point === null ? null : Number(options.point);
  const { at, spans } = report.peak!;
  const place = report.rankings.find(({ stat }) => stat === "agentsAtOnce");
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
  const count = format.count(report.peakAgents, locale);
  const big = {
    fontSize: `${vp.portrait ? 18 : clamp(20, vp.w * 0.019, 32)}px`,
    fontWeight: "700",
    lineHeight: "1",
    letterSpacing: "-0.04em",
  };
  return slideFrame(h, vp, {
    title: marked(slideHeadline(m, "agents", report, locale), [
      {
        text: count,
        view: key(
          h,
          passed(h, {
            marks: spans.map((span) => startOf(span.startedAt)),
            delay: SWEEP_DELAY,
            duration: RISE,
            locale,
            zeros: true,
          }),
        ),
      },
    ]),
    ...(place ? { rank: rankOf<Msg>(m, locale, place.topPercent) } : {}),
    line: place
      ? marked(m(msg`Typical is ${{ typical: format.count(place.typical, locale) }}.`), [
          {
            text: format.count(place.typical, locale),
            view: h.b.children(format.count(place.typical, locale)),
          },
        ])
      : null,
    chart: h.div.class("contents").children(
      h.div
        .attr("data-wrapped-art", "agents")
        .style({
          position: "relative",
          flex: "1",
          minHeight: "0",
          display: "flex",
          flexDirection: "column",
          justifyContent: "center",
          paddingTop: vp.portrait ? "30px" : "38px",
        })
        .on("pointerleave", onPoint(null))
        .children(
          ...lanes.map((span, index) => {
            const start = startOf(span.startedAt);
            const left = start * now;
            const right = now + clamp(0, (span.endedAt - at) / after, 1) * (100 - now);
            const thin = { position: "absolute", top: "18%", bottom: "18%" };
            return h.div
              .key(`${span.startedAt}-${span.endedAt}-${index}`)
              .attr("data-wrapped-row", String(index))
              .style({
                position: "relative",
                flex: "1",
                minHeight: "0",
                maxHeight: vp.portrait ? "104px" : "96px",
                opacity: pointed === null || pointed === index ? "1" : "0.28",
                transition: "opacity 160ms ease",
              })
              .on(
                "pointerenter",
                onlyMouse(() => onPoint(String(index))),
              )
              .on("click", onPoint(String(index)))
              .children(
                h.span.class("wr-run").style({
                  ...thin,
                  left: `${left}%`,
                  width: `max(6px, ${now - left}%)`,
                  borderRadius: "999px 0 0 999px",
                  background: "linear-gradient(90deg, #7DE3FF, #FFFFFF 85%)",
                  animationDuration: `${Math.max(120, Math.round((1 - start) * RISE))}ms`,
                  ...d(SWEEP_DELAY + Math.round(start * RISE)),
                }),
                h.span.class("wr-run").style({
                  ...thin,
                  left: `${now}%`,
                  width: `max(4px, ${right - now}%)`,
                  borderRadius: "0 999px 999px 0",
                  background: "rgba(255,255,255,.3)",
                  animationDuration: "700ms",
                  ...d(SWEEP_DELAY + RISE + 260),
                }),
              );
          }),
          h.div
            .attr("aria-hidden", "true")
            .class("wr-sweep")
            .style({
              position: "absolute",
              top: vp.portrait ? "26px" : "32px",
              bottom: "0",
              left: "0",
              width: `${now}%`,
              borderRight: "3px solid #FFFFFF",
              pointerEvents: "none",
              animationDuration: `${RISE}ms`,
              ...d(SWEEP_DELAY),
            }),
          h.span
            .class("hz-fade")
            .style({
              position: "absolute",
              top: "0",
              left: "0",
              width: `${now}%`,
              display: "flex",
              justifyContent: "flex-end",
              pointerEvents: "none",
              ...d(SWEEP_DELAY + RISE),
            })
            .children(label(h, vp, true, big, clock(at))),
        ),
      h.div
        .style({
          display: "flex",
          justifyContent: "space-between",
          marginTop: "14px",
          gap: "16px",
        })
        .children(
          h.span
            .attr("data-wrapped-pointed", run ? "" : undefined)
            .children(
              label(
                h,
                vp,
                true,
                {},
                run
                  ? m(
                      msg`${{ from: clock(run.startedAt) }} to ${{ to: clock(run.endedAt) }}, ${{ minutes: format.count(Math.max(1, Math.round((run.endedAt - run.startedAt) / 60_000)), locale) }} min`,
                    )
                  : new Intl.DateTimeFormat(locale, { month: "long", day: "numeric" }).format(at),
              ),
            ),
          place ? comparedDays(h, options) : null,
        ),
    ),
  });
};

/* ───────────────────────── Title ───────────────────────── */

const ReportArg = Schema.declare(
  (input: unknown): input is WrappedReport => typeof input === "object" && input !== null,
);
const VpArg = Schema.declare(
  (input: unknown): input is Vp => typeof input === "object" && input !== null,
);

/** The tower a pointer reads on the title's city, or its record day when it reads none. */
export const CityPoint = Schema.NullOr(
  Schema.Struct({
    day: Schema.String,
    prompts: Schema.Number,
    x: Schema.Number,
    top: Schema.Number,
    pointed: Schema.Boolean,
  }),
);
export type CityPoint = typeof CityPoint.Type;

/**
 * The year as a city on its canvas: laid out around the sentence, grown once, painted again for
 * each tower pointed at, and read by a pointer once it stands.
 */
export const PaintWrappedCity = Mount.makeStream(
  "PaintWrappedCity",
  { args: { report: ReportArg, vp: VpArg } },
  (node: HTMLElement, args, changes) =>
    Stream.callback<CityPoint>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const canvas = node.querySelector("canvas");
          const text = node.querySelector<HTMLElement>("[data-wrapped-title-text]");
          let city: City | null = null;
          let pointed: City["record"] | null = null;
          let frame = 0;
          const startedAt = performance.now();
          const tell = () => {
            if (!city) return Queue.offerUnsafe(queue, null);
            const tower = pointed ?? city.record;
            Queue.offerUnsafe(queue, {
              day: tower.day,
              prompts: tower.prompts,
              x: (tower.lot[0][0] + tower.lot[2][0]) / 2,
              top: pointed ? tower.lot[3][1] - tower.height : city.peak,
              pointed: pointed !== null,
            });
          };
          const lay = (vp: Vp) => {
            cancelAnimationFrame(frame);
            if (!canvas || !text) return;
            city = layCity(
              args.report,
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
            pointed = null;
            tell();
            if (!city) return;
            const laid = city;
            canvas.width = Math.round(laid.w * laid.ratio);
            canvas.height = Math.round(laid.h * laid.ratio);
            const context = canvas.getContext("2d");
            const tick = (now: number) => {
              const elapsed = now - startedAt;
              const done = elapsed >= CITY_DONE || prefersReducedMotion();
              if (context) paintCity(context, laid, done ? Infinity : elapsed, null);
              if (!done) frame = requestAnimationFrame(tick);
            };
            tick(performance.now());
          };
          // Nothing can be read while the city still grows.
          const point = (tower: City["record"] | null) => {
            if (!city || performance.now() - startedAt < CITY_DONE || tower === pointed) return;
            pointed = tower;
            const context = canvas?.getContext("2d");
            if (context) paintCity(context, city, Infinity, pointed);
            tell();
          };
          const read = (event: PointerEvent | MouseEvent) => {
            const box = node.getBoundingClientRect();
            if (city) point(towerAt(city, event.clientX - box.left, event.clientY - box.top));
          };
          const move = (event: PointerEvent) => {
            if (event.pointerType === "mouse") read(event);
          };
          const leave = () => point(null);
          node.addEventListener("pointermove", move);
          node.addEventListener("click", read);
          node.addEventListener("pointerleave", leave);
          lay(args.vp);
          const stop = () => {
            cancelAnimationFrame(frame);
            node.removeEventListener("pointermove", move);
            node.removeEventListener("click", read);
            node.removeEventListener("pointerleave", leave);
          };
          return { stop, lay };
        }),
        ({ stop }) => Effect.sync(stop),
      ).pipe(
        Effect.flatMap(({ lay }) =>
          Effect.forkScoped(Stream.runForEach(changes, (next) => Effect.sync(() => lay(next.vp)))),
        ),
      ),
    ),
);

/** The person's title over their year as a city. The day that earned it goes up last. */
export const titleCitySlide = <Msg>(
  h: Html.H<Msg>,
  options: SlideOptions & {
    readonly point: CityPoint;
    readonly onPoint: (point: CityPoint) => Msg;
  },
) => {
  const { report, vp, m, locale, point } = options;
  const { w, h: height, m: edge, portrait } = vp;
  const title = titleSlide(m, report, locale);
  const heading = m(msg`You’re the ${{ title: title.name }}`);
  const date =
    point === null
      ? ""
      : new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", timeZone: "UTC" }).format(
          Date.parse(point.day),
        );
  const value = point === null ? "" : format.count(point.prompts, locale);
  const what =
    point === null
      ? ""
      : m(
          msg`${plural({ count: point.prompts }, { one: part`prompt on ${{ date }}`, other: part`prompts on ${{ date }}` })}`,
        );
  // The tag's half width keeps it on the screen.
  const half =
    Math.max(measure(value, tagSize(vp), 700, -0.045), measure(what, labelSize(vp), 600, -0.01)) /
      2 +
    (point?.pointed === true ? 14 : 0);
  return h.div
    .class("hz-abs")
    .attr("data-wrapped-art", "title")
    .style({ inset: "0" })
    .onMount(PaintWrappedCity({ report, vp }).pipe(Mount.map(options.onPoint)))
    .children(
      h.canvas
        .attr("aria-hidden", "true")
        .class("hz-abs")
        .style({ inset: "0", width: "100%", height: "100%" }),
      h.div
        .class("hz-abs")
        .attr("data-wrapped-title-text", "")
        .style({
          left: `${edge}px`,
          top: `${vp.top}px`,
          maxWidth: `${portrait ? w - edge * 2 : w * 0.62}px`,
          pointerEvents: "none",
        })
        .children(
          h.h2
            .style({
              margin: "0",
              marginLeft: "-0.03em",
              fontSize: `${
                portrait
                  ? clamp(40, Math.min(w * 0.135, height * 0.074), 96)
                  : clamp(44, Math.min(w * 0.076, height * 0.135), 156)
              }px`,
              fontWeight: "700",
              lineHeight: "0.96",
              letterSpacing: "-0.055em",
            })
            .children(
              h.span.class("hz-mask").children(
                h.span
                  .class("hz-up")
                  .style(d(60))
                  .children(
                    ...marked(heading, [
                      {
                        text: title.name,
                        view: h.span
                          .style({ display: "block", color: "var(--hg-accent)" })
                          .children(title.name),
                      },
                    ]),
                  ),
              ),
            ),
          h.p
            .class("hz-statement hz-fade")
            .style({
              marginTop: `${portrait ? 12 : clamp(10, height * 0.02, 22)}px`,
              ...d(200),
            })
            .children(title.line),
        ),
      point === null
        ? null
        : h.div
            .class("hz-abs wr-tag")
            .attr("data-pointed", String(point.pointed))
            .attr("data-wrapped-pointed", "")
            .style({
              left: "0",
              top: "0",
              transform: `translate(${clamp(edge + half, point.x, w - edge * 0.5 - half)}px, ${point.top - 12}px) translate(-50%, -100%)`,
            })
            .children(
              h.div
                .class("hz-fade")
                .style(d(RECORD_AT + 260))
                .children(
                  h.div.style({ fontSize: `${tagSize(vp)}px` }).children(value),
                  h.div.style({ fontSize: `${labelSize(vp)}px` }).children(what),
                ),
            ),
    );
};
