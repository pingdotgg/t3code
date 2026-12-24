import type * as Html from "effect/ui/html/Html";

// A static bar chart of plain divs: heights are percentages of the largest value, nothing
// animates, and each bar's `title` carries its label and formatted value for hover.

export type BarTone = "default" | "muted" | "success" | "warning" | "error" | "info";

const TONES: Record<BarTone, string> = {
  default: "bg-primary/80",
  muted: "bg-muted-foreground/40",
  success: "bg-success/80",
  warning: "bg-warning/80",
  error: "bg-error/80",
  info: "bg-info/80",
};

export interface BarDatum {
  readonly key: string;
  readonly label: string;
  readonly value: number;
  readonly tone?: BarTone | undefined;
}

export const BarChart = <M>(
  h: Html.H<M>,
  options: {
    /** The chart's accessible name, such as "Daily cost". */
    readonly label: string;
    readonly data: ReadonlyArray<BarDatum>;
    /** The value of a full-height bar; the largest datum by default. */
    readonly max?: number | undefined;
    readonly formatValue?: ((value: number) => string) | undefined;
    /** Show the first and last labels under the bars. */
    readonly showAxis?: boolean | undefined;
  },
) => {
  const max = options.max ?? Math.max(0, ...options.data.map((datum) => datum.value));
  const format = options.formatValue ?? String;
  const first = options.data[0];
  const last = options.data.at(-1);
  return h.figure
    .attr("data-slot", "bar-chart")
    .attr("aria-label", options.label)
    .class("m-0 flex flex-col gap-1")
    .children(
      h.div
        .attr("role", "list")
        .class("flex h-32 items-end gap-px")
        .children(
          options.data.map((datum) => {
            const percent = max > 0 ? Math.max(0, Math.min(100, (datum.value / max) * 100)) : 0;
            return h.div
              .key(datum.key)
              .attr("role", "listitem")
              .attr("aria-label", `${datum.label}: ${format(datum.value)}`)
              .attr("title", `${datum.label}: ${format(datum.value)}`)
              .class("flex h-full min-w-0 flex-1 items-end")
              .children(
                h.div
                  .attr("style", `height:${percent}%`)
                  .class(
                    "w-full rounded-t-[2px]",
                    datum.value > 0 ? "min-h-px" : "",
                    TONES[datum.tone ?? "default"],
                  ),
              );
          }),
        ),
      options.showAxis && first !== undefined && last !== undefined
        ? h.div
            .attr("aria-hidden", "true")
            .class("flex justify-between text-[10px] tabular-nums text-muted-foreground")
            .children(h.span.children(first.label), h.span.children(last.label))
        : null,
    );
};
