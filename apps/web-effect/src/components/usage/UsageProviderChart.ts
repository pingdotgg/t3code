import * as Mount from "effect/ui/Mount";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import type { UsageProviderKind, UsageSummaryInput } from "@t3tools/contracts/usage";
import {
  enumerateDays,
  enumerateHourStarts,
  formatDayShort,
  formatHourShort,
  formatTokens,
  formatUsd,
} from "@t3tools/shared/usageFormat";
import { formatRelativeHourShort } from "@t3tools/shared/usageFormatCopy";
import type { DailyTotals, HourlyTotals, MergedUsage } from "@t3tools/shared/usageMerge";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import type { M as Messages } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { ProviderIcon } from "../composer/providerIcons.ts";
import { isUsageProviderKind, PROVIDER_ORDER, PROVIDER_PRESENTATION } from "./usagePresentation.ts";

// apps/web/src/components/usage/UsageProviderChart.tsx: one smoothed line and a faint area per
// provider, each from zero, over a nice-number grid. Hover shows the period's figures.

const VIEW_WIDTH = 960;
const VIEW_HEIGHT = 260;
const TICK_COUNT = 4;
const PLOT_TOP = 8;

interface Point {
  readonly x: number;
  readonly y: number;
}

const valueFor = (
  totals: DailyTotals | HourlyTotals | undefined,
  provider: UsageProviderKind,
  metric: "cost" | "tokens",
) => {
  const entry = totals?.byProvider.get(provider);
  if (entry === undefined) return 0;
  return metric === "tokens" ? entry.totalTokens : entry.costUsd;
};

function monotoneTangents(points: ReadonlyArray<Point>): ReadonlyArray<number> {
  const count = points.length;
  if (count < 2) return [0];
  const slopes: number[] = [];
  for (let index = 0; index < count - 1; index += 1) {
    const dx = (points[index + 1]?.x ?? 0) - (points[index]?.x ?? 0);
    const dy = (points[index + 1]?.y ?? 0) - (points[index]?.y ?? 0);
    slopes.push(dx === 0 ? 0 : dy / dx);
  }
  const tangents: number[] = Array.from({ length: count }, () => 0);
  tangents[0] = slopes[0] ?? 0;
  tangents[count - 1] = slopes[count - 2] ?? 0;
  for (let index = 1; index < count - 1; index += 1) {
    const previous = slopes[index - 1] ?? 0;
    const next = slopes[index] ?? 0;
    tangents[index] = previous * next <= 0 ? 0 : (previous + next) / 2;
  }
  for (let index = 0; index < count - 1; index += 1) {
    const slope = slopes[index] ?? 0;
    if (slope === 0) {
      tangents[index] = 0;
      tangents[index + 1] = 0;
      continue;
    }
    const a = (tangents[index] ?? 0) / slope;
    const b = (tangents[index + 1] ?? 0) / slope;
    const magnitude = a * a + b * b;
    if (magnitude > 9) {
      const scale = 3 / Math.sqrt(magnitude);
      tangents[index] = scale * a * slope;
      tangents[index + 1] = scale * b * slope;
    }
  }
  return tangents;
}

function curvePath(points: ReadonlyArray<Point>): string {
  if (points.length < 2) return "";
  const tangents = monotoneTangents(points);
  const first = points[0];
  if (first === undefined) return "";
  let path = `M${first.x.toFixed(2)},${first.y.toFixed(2)}`;
  for (let index = 0; index < points.length - 1; index += 1) {
    const from = points[index];
    const to = points[index + 1];
    if (from === undefined || to === undefined) continue;
    const dx = to.x - from.x;
    const c1 = { x: from.x + dx / 3, y: from.y + ((tangents[index] ?? 0) * dx) / 3 };
    const c2 = { x: to.x - dx / 3, y: to.y - ((tangents[index + 1] ?? 0) * dx) / 3 };
    path += ` C${c1.x.toFixed(2)},${c1.y.toFixed(2)} ${c2.x.toFixed(2)},${c2.y.toFixed(2)} ${to.x.toFixed(2)},${to.y.toFixed(2)}`;
  }
  return path;
}

const areaPath = (line: string) =>
  line === "" ? "" : `${line} L${VIEW_WIDTH},${VIEW_HEIGHT} L0,${VIEW_HEIGHT} Z`;

function niceScale(peak: number, count: number) {
  if (peak <= 0) return { max: 0, ticks: [0] };
  const rawStep = peak / count;
  const magnitude = 10 ** Math.floor(Math.log10(rawStep));
  const normalized = rawStep / magnitude;
  const step = (normalized > 5 ? 10 : normalized > 2 ? 5 : normalized > 1 ? 2 : 1) * magnitude;
  const max = Math.ceil(peak / step) * step;
  const ticks: number[] = [];
  for (let value = 0; value <= max + step * 1e-6; value += step) ticks.push(value);
  return { max, ticks };
}

const valueToY = (value: number, max: number) =>
  max === 0 ? VIEW_HEIGHT : VIEW_HEIGHT - (value / max) * (VIEW_HEIGHT - PLOT_TOP);

const UsageProviderChartProps = Schema.Struct({
  providers: Schema.Array(Schema.String),
  loadingProviders: Schema.Array(Schema.String),
  /** One per period: its axis label, its tooltip label, and each provider's value. */
  periods: Schema.Array(
    Schema.Struct({
      key: Schema.String,
      label: Schema.String,
      tooltip: Schema.String,
      values: Schema.Record(Schema.String, Schema.Number),
    }),
  ),
  metric: Schema.Literals(["cost", "tokens"]),
  hourly: Schema.Boolean,
});

const UsageProviderChartMessage = UiSchema.TaggedEnum({
  MovedPointer: { index: Schema.NullOr(Schema.Number) },
});

/** The window's periods, each with every provider's value from the merged totals. */
export function windowChartPeriods(
  input: UsageSummaryInput,
  data: Pick<MergedUsage, "daily" | "hourly">,
  metric: "cost" | "tokens",
  format: {
    readonly hour12: boolean;
    readonly locale: string | undefined;
    readonly m: Messages;
  },
) {
  const { hour12, locale, m } = format;
  const byPeriod = new Map<string, DailyTotals | HourlyTotals>();
  const periods =
    input.resolution === "hour"
      ? (input.sinceTime && input.untilTime
          ? enumerateHourStarts(input.sinceTime, input.untilTime)
          : []
        ).map((hourStart) => {
          const label = formatHourShort(hourStart, input.timeZone, hour12, locale);
          return {
            key: hourStart,
            label,
            tooltip:
              input.untilTime === undefined
                ? label
                : formatRelativeHourShort(
                    hourStart,
                    input.untilTime,
                    input.timeZone,
                    hour12,
                    m,
                    locale,
                  ),
          };
        })
      : enumerateDays(input.sinceDay, input.untilDay).map((day) => {
          const label = formatDayShort(day, locale);
          return { key: day, label, tooltip: label };
        });
  if (input.resolution === "hour")
    for (const entry of data.hourly) byPeriod.set(entry.hourStart, entry);
  else for (const entry of data.daily) byPeriod.set(entry.day, entry);
  return periods.map((period) => ({
    ...period,
    values: Object.fromEntries(
      PROVIDER_ORDER.map((provider) => [
        provider,
        valueFor(byPeriod.get(period.key), provider, metric),
      ]),
    ),
  }));
}

const TOOLTIP_GAP = 12;

/**
 * apps/web's UsageChartPlot pointer handling: the hovered period is the nearest point, and the
 * tooltip follows the pointer, flipping to stay inside the plot. Placement is written to CSS
 * variables on the plot so moving within one period re-renders nothing.
 */
export const trackPlotPointer = (
  node: HTMLElement,
  initial: { readonly count: number },
  changes: Stream.Stream<{ readonly count: number }>,
) =>
  Stream.callback<number | null>((queue) =>
    Effect.gen(function* () {
      let count = initial.count;
      let index: number | null = null;
      // The pointer's x as a fraction of the plot, so a period change re-derives the hovered one.
      let fraction: number | null = null;
      const report = () => {
        const next =
          fraction === null || count === 0
            ? null
            : Math.min(count - 1, Math.max(0, Math.round(fraction * (count - 1))));
        if (next === index) return;
        index = next;
        Queue.offerUnsafe(queue, next);
      };
      yield* Stream.runForEach(changes, (next) =>
        Effect.sync(() => {
          count = next.count;
          report();
        }),
      ).pipe(Effect.forkScoped);
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          let pointer: { x: number; y: number } | null = null;
          let frame = 0;
          let waits = 0;
          const place = () => {
            frame = 0;
            if (pointer === null) return;
            const tooltip = node.querySelector<HTMLElement>("[data-slot=usage-chart-tooltip]");
            if (tooltip === null) {
              // The hovered period renders after this mount reports it; wait a few frames for it.
              if (waits < 10) {
                waits += 1;
                frame = requestAnimationFrame(place);
              }
              return;
            }
            waits = 0;
            const width = tooltip.offsetWidth;
            const height = tooltip.offsetHeight;
            const left =
              pointer.x + TOOLTIP_GAP + width <= node.clientWidth
                ? pointer.x + TOOLTIP_GAP
                : pointer.x - TOOLTIP_GAP - width;
            const top =
              pointer.y + TOOLTIP_GAP + height <= node.clientHeight
                ? pointer.y + TOOLTIP_GAP
                : pointer.y - TOOLTIP_GAP - height;
            node.style.setProperty(
              "--usage-tooltip-left",
              `${Math.min(Math.max(0, left), Math.max(0, node.clientWidth - width))}px`,
            );
            node.style.setProperty(
              "--usage-tooltip-top",
              `${Math.min(Math.max(0, top), Math.max(0, node.clientHeight - height))}px`,
            );
          };
          const onMove = (event: MouseEvent) => {
            const bounds = node.getBoundingClientRect();
            if (bounds.width === 0 || count === 0) return;
            const x = Math.min(bounds.width, Math.max(0, event.clientX - bounds.left));
            const y = Math.min(bounds.height, Math.max(0, event.clientY - bounds.top));
            pointer = { x, y };
            fraction = x / bounds.width;
            report();
            // The tooltip's size is known only once the new period has rendered.
            if (frame === 0) frame = requestAnimationFrame(place);
          };
          const onLeave = () => {
            pointer = null;
            fraction = null;
            index = null;
            Queue.offerUnsafe(queue, null);
          };
          node.addEventListener("mousemove", onMove);
          node.addEventListener("mouseleave", onLeave);
          return () => {
            if (frame !== 0) cancelAnimationFrame(frame);
            node.removeEventListener("mousemove", onMove);
            node.removeEventListener("mouseleave", onLeave);
          };
        }),
        (cleanup) => Effect.sync(cleanup),
      );
    }),
  );

const TrackPlotPointer = Mount.makeStream(
  "TrackPlotPointer",
  { args: { count: Schema.Number } },
  trackPlotPointer,
);

export const UsageProviderChart = Html.component({
  name: "UsageProviderChart",
  props: UsageProviderChartProps,
  model: Schema.Struct({ hover: Schema.NullOr(Schema.Number) }),
  message: UsageProviderChartMessage,
  reads: { i18n: I18n },
  restore: false,
}).make({
  init: () => ({ hover: null }),
  update: {
    MovedPointer: ($, { index }) => $.evolve({ hover: index }),
  },
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n.locale);
    const locale = h.reads.i18n.locale;
    const props = h.props;
    const providers = props.providers.filter(isUsageProviderKind);
    const loading = new Set(props.loadingProviders);
    const columns = props.periods.map((period) => {
      const bands = PROVIDER_ORDER.map((provider) => ({
        provider,
        value: period.values[provider] ?? 0,
      }));
      return { bands, total: bands.reduce((sum, band) => sum + band.value, 0) };
    });
    // Layered series each start at zero; summing peaks would waste plot height.
    const peak = columns.reduce(
      (max, column) => column.bands.reduce((inner, band) => Math.max(inner, band.value), max),
      0,
    );
    const placeholder = peak === 0 && loading.size > 0;
    const scale = placeholder
      ? { max: TICK_COUNT, ticks: Array.from({ length: TICK_COUNT + 1 }, (_, index) => index) }
      : niceScale(peak, TICK_COUNT);
    const count = props.periods.length;
    const stepX = count < 2 ? 0 : VIEW_WIDTH / (count - 1);
    const paths = providers
      .map((provider) => {
        const slot = PROVIDER_ORDER.indexOf(provider);
        const line = curvePath(
          columns.map((column, index) => ({
            x: index * stepX,
            y: valueToY(column.bands[slot]?.value ?? 0, scale.max),
          })),
        );
        return {
          provider,
          loading: loading.has(provider),
          total: columns.reduce((sum, column) => sum + (column.bands[slot]?.value ?? 0), 0),
          line,
        };
      })
      .toSorted((a, b) => b.total - a.total);
    const format = (value: number) =>
      props.metric === "tokens" ? formatTokens(value, locale) : formatUsd(value, locale);
    const series = (busy: boolean) =>
      busy ? "transition-opacity opacity-40 delay-150" : "transition-opacity";
    const toY = (value: number) => valueToY(value, scale.max);
    const hover = model.hover;
    const hovered = hover === null ? undefined : props.periods[hover];
    const hoveredColumn = hover === null ? undefined : columns[hover];
    const middle = props.periods[Math.floor(count / 2)];
    const svg = (tag: string) => h.el(tag);
    const caption = props.hourly
      ? props.metric === "tokens"
        ? m(msg("Hourly processed tokens by provider"))
        : m(msg("Hourly cost by provider"))
      : props.metric === "tokens"
        ? m(msg("Daily processed tokens by provider"))
        : m(msg("Daily cost by provider"));

    return h.div.class("flex flex-col gap-1").children(
      h.div.class("flex gap-2").children(
        h.div
          .attr("aria-hidden", "true")
          .class("relative h-56 w-14 shrink-0")
          .children(
            placeholder
              ? null
              : scale.ticks.map((tick) =>
                  h.span
                    .key(String(tick))
                    .attr("style", `top:${(toY(tick) / VIEW_HEIGHT) * 100}%`)
                    .class(
                      "absolute right-0 -translate-y-1/2 text-3xs text-muted-foreground tabular-nums",
                    )
                    .children(tick === 0 ? "0" : format(tick)),
                ),
          ),
        h.div
          .class("relative h-56 flex-1")
          .onMount(
            TrackPlotPointer({ count }).pipe(
              Mount.map((index) => UsageProviderChartMessage.MovedPointer({ index })),
            ),
          )
          .children(
            svg("svg")
              .attrs({
                class: "h-full w-full",
                viewBox: `0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`,
                preserveAspectRatio: "none",
                "aria-hidden": "true",
              })
              .children(
                scale.ticks.map((tick) =>
                  svg("line")
                    .key(`tick:${tick}`)
                    .attrs({
                      x1: "0",
                      x2: String(VIEW_WIDTH),
                      y1: String(toY(tick)),
                      y2: String(toY(tick)),
                      stroke: "currentColor",
                      "stroke-width": "1",
                      class: "text-border",
                      "vector-effect": "non-scaling-stroke",
                    }),
                ),
                paths.map((path) =>
                  svg("path")
                    .key(`area:${path.provider}`)
                    .attrs({
                      d: areaPath(path.line),
                      class: series(path.loading),
                      fill: PROVIDER_PRESENTATION[path.provider].color,
                      "fill-opacity": "0.12",
                    }),
                ),
                paths.map((path) =>
                  svg("path")
                    .key(`line:${path.provider}`)
                    .attrs({
                      d: path.line,
                      class: series(path.loading),
                      fill: "none",
                      stroke: PROVIDER_PRESENTATION[path.provider].color,
                      "stroke-width": "2",
                      "vector-effect": "non-scaling-stroke",
                    }),
                ),
                hover === null
                  ? null
                  : svg("line").attrs({
                      x1: String(hover * stepX),
                      x2: String(hover * stepX),
                      y1: String(PLOT_TOP),
                      y2: String(VIEW_HEIGHT),
                      stroke: "currentColor",
                      "stroke-width": "1",
                      class: "text-muted-foreground",
                      "vector-effect": "non-scaling-stroke",
                    }),
              ),
            hovered === undefined || hoveredColumn === undefined
              ? null
              : h.div
                  .attr("data-slot", "usage-chart-tooltip")
                  .attr(
                    "style",
                    "left:var(--usage-tooltip-left, 0px);top:var(--usage-tooltip-top, 0px)",
                  )
                  .class(
                    "surface-glass pointer-events-none absolute z-10 min-w-36 max-w-full rounded-xl border border-border/50 px-2.5 py-2 text-xs shadow-lg",
                  )
                  .children(
                    h.div.class("mb-1 text-muted-foreground").children(hovered.tooltip),
                    providers.map((provider) =>
                      h.div
                        .key(provider)
                        .class("flex items-center justify-between gap-3")
                        .children(
                          h.span.class("flex items-center gap-1.5 text-muted-foreground").children(
                            ProviderIcon(h, {
                              driver: PROVIDER_PRESENTATION[provider].driver,
                              displayName: PROVIDER_PRESENTATION[provider].label,
                              size: 12,
                            }),
                            PROVIDER_PRESENTATION[provider].label,
                          ),
                          h.span
                            .class(
                              "tabular-nums",
                              loading.has(provider) ? "text-muted-foreground" : "text-foreground",
                            )
                            .children(
                              format(
                                hoveredColumn.bands.find((band) => band.provider === provider)
                                  ?.value ?? 0,
                              ),
                            ),
                        ),
                    ),
                    h.div
                      .class(
                        "mt-1 flex items-center justify-between gap-3 border-t border-border pt-1",
                      )
                      .children(
                        h.span.class("text-muted-foreground").children(m(msg("Total"))),
                        h.span
                          .class(
                            "tabular-nums",
                            providers.some((provider) => loading.has(provider))
                              ? "text-muted-foreground"
                              : "text-foreground",
                          )
                          .children(format(hoveredColumn.total)),
                      ),
                  ),
          ),
      ),
      h.div
        .attr("aria-hidden", "true")
        .class("flex justify-between pl-16 text-3xs text-muted-foreground uppercase")
        .children(
          h.span.children(props.periods[0]?.label ?? ""),
          h.span.children(middle?.label ?? ""),
          h.span.children(props.periods[count - 1]?.label ?? ""),
        ),
      // The plot and its axes are hover-only; this carries the same figures for screen readers.
      h.div.class("sr-only").children(
        h.table.children(
          h.caption.children(caption),
          h.thead.children(
            h.tr.children(
              h.th.attr("scope", "col").children(props.hourly ? m(msg("Hour")) : m(msg("Day"))),
              providers.map((provider) =>
                h.th
                  .key(provider)
                  .attr("scope", "col")
                  .children(PROVIDER_PRESENTATION[provider].label),
              ),
              providers.length > 1 ? h.th.attr("scope", "col").children(m(msg("Total"))) : null,
            ),
          ),
          h.tbody.children(
            props.periods.map((period, index) =>
              h.tr.key(period.key).children(
                h.th.attr("scope", "row").children(period.tooltip),
                providers.map((provider) =>
                  h.td
                    .key(provider)
                    .children(
                      format(
                        columns[index]?.bands.find((band) => band.provider === provider)?.value ??
                          0,
                      ),
                    ),
                ),
                providers.length > 1 ? h.td.children(format(columns[index]?.total ?? 0)) : null,
              ),
            ),
          ),
        ),
      ),
    );
  },
});
