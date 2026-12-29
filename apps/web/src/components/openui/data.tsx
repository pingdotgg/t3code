import type { ComponentRenderProps } from "@openuidev/react-lang";
import { OPENUI_MAX_TABLE_COLUMNS, OPENUI_MAX_TABLE_ROWS } from "@t3tools/openui/expandedSize";
import { useGT } from "gt-react";

import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../ui/table";
import { buildChartModel, CHART_HEIGHT, CHART_WIDTH, formatChartNumber } from "./chartGeometry";
import { OpenUiMore } from "./content";
import { asOneOf, asOptionalText, asText, asTexts, capList, elementsOf } from "./openUiProps";

function cellText(value: unknown): string {
  return typeof value === "string" || typeof value === "number" ? asText(value) : "";
}

export function TableRenderer({ props }: ComponentRenderProps) {
  const columns = capList(asTexts(props.columns), OPENUI_MAX_TABLE_COLUMNS);
  const rows = capList(Array.isArray(props.rows) ? props.rows : [], OPENUI_MAX_TABLE_ROWS);
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <Table>
        <TableHeader>
          <TableRow>
            {columns.shown.map((column, index) => (
              // oxlint-disable-next-line react/no-array-index-key -- columns are positional
              <TableHead key={index} scope="col" dir="auto" className="whitespace-normal">
                {column}
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.shown.map((row, rowIndex) => (
            // oxlint-disable-next-line react/no-array-index-key -- rows are positional
            <TableRow key={rowIndex}>
              {columns.shown.map((_, columnIndex) => (
                // oxlint-disable-next-line react/no-array-index-key -- cells are positional
                <TableCell key={columnIndex} dir="auto" className="whitespace-normal wrap-anywhere">
                  {cellText(Array.isArray(row) ? row[columnIndex] : undefined)}
                </TableCell>
              ))}
            </TableRow>
          ))}
        </TableBody>
      </Table>
      <OpenUiMore count={rows.hidden} />
      <OpenUiMore count={columns.hidden} />
    </div>
  );
}

const SERIES_COLORS = [
  "text-info",
  "text-success",
  "text-warning",
  "text-destructive",
  "text-primary",
  "text-muted-foreground",
  "text-foreground",
  "text-info-foreground",
] as const;

const seriesColor = (index: number) => SERIES_COLORS[index % SERIES_COLORS.length];

export function ChartRenderer({ props }: ComponentRenderProps) {
  const gt = useGT();
  const kind = asOneOf(props.kind, ["bar", "line"] as const) ?? "bar";
  const title = asOptionalText(props.title);
  const model = buildChartModel({
    kind,
    labels: asTexts(props.labels),
    series: elementsOf(props.series, "Series").map((series) => ({
      name: asText(series.props.name),
      values: Array.isArray(series.props.values) ? series.props.values : [],
    })),
  });
  const summary =
    kind === "bar"
      ? gt`Bar chart with ${{ series: model.series.length }} series and ${{ points: model.count }} points`
      : gt`Line chart with ${{ series: model.series.length }} series and ${{ points: model.count }} points`;
  const label = title ? `${title}. ${summary}` : summary;
  const showLegend = model.series.length > 1;

  return (
    <figure className="m-0 flex min-w-0 flex-col gap-2">
      {title ? (
        <figcaption dir="auto" className="font-medium">
          {title}
        </figcaption>
      ) : null}
      <svg
        role="img"
        aria-label={label}
        viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`}
        className="h-auto w-full max-w-xl text-muted-foreground"
      >
        {model.yTicks.map((tick, index) => (
          // oxlint-disable-next-line react/no-array-index-key -- ticks are positional
          <g key={index}>
            <line
              x1={model.plot.left}
              x2={model.plot.right}
              y1={tick.y}
              y2={tick.y}
              stroke="currentColor"
              strokeOpacity={0.25}
              strokeWidth={1}
            />
            <text
              x={model.plot.left - 4}
              y={tick.y}
              textAnchor="end"
              dominantBaseline="middle"
              fontSize={9}
              fill="currentColor"
            >
              {tick.text}
            </text>
          </g>
        ))}
        {model.xTicks.map((tick, index) => (
          <text
            // oxlint-disable-next-line react/no-array-index-key -- ticks are positional
            key={index}
            x={tick.x}
            y={model.plot.bottom + 13}
            textAnchor="middle"
            fontSize={9}
            fill="currentColor"
          >
            {tick.text}
          </text>
        ))}
        {model.bars.map((bar) => (
          <rect
            key={`${bar.series}:${bar.x}`}
            x={bar.x}
            y={bar.y}
            width={bar.width}
            height={bar.height}
            className={seriesColor(bar.series)}
            fill="currentColor"
          />
        ))}
        {model.lines.map((line) => (
          <g key={line.series} className={seriesColor(line.series)}>
            {line.runs.map((run, index) => (
              <polyline
                // oxlint-disable-next-line react/no-array-index-key -- runs are positional
                key={index}
                points={run}
                fill="none"
                stroke="currentColor"
                strokeWidth={1.75}
                strokeLinejoin="round"
                strokeLinecap="round"
              />
            ))}
            {line.dots.length <= 40
              ? line.dots.map((dot, index) => (
                  // oxlint-disable-next-line react/no-array-index-key -- dots are positional
                  <circle key={index} cx={dot.x} cy={dot.y} r={2.25} fill="currentColor" />
                ))
              : null}
          </g>
        ))}
      </svg>
      {showLegend ? (
        <ul className="my-0! flex list-none flex-wrap gap-x-4 gap-y-1 ps-0! text-xs">
          {model.series.map((series, index) => (
            // oxlint-disable-next-line react/no-array-index-key -- series are positional
            <li key={index} className="m-0! flex items-center gap-1.5" dir="auto">
              <span
                aria-hidden
                className={`size-2.5 rounded-sm bg-current ${seriesColor(index)}`}
              />
              {series.name}
            </li>
          ))}
        </ul>
      ) : null}
      {model.truncated ? (
        <div className="text-muted-foreground text-xs">{gt`Showing the first part of this chart.`}</div>
      ) : null}
      <table className="sr-only">
        <caption>{label}</caption>
        <thead>
          <tr>
            <th scope="col">{gt`Label`}</th>
            {model.series.map((series, index) => (
              // oxlint-disable-next-line react/no-array-index-key -- series are positional
              <th key={index} scope="col">
                {series.name}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {model.labels.map((pointLabel, pointIndex) => (
            // oxlint-disable-next-line react/no-array-index-key -- points are positional
            <tr key={pointIndex}>
              <th scope="row">{pointLabel}</th>
              {model.series.map((series, seriesIndex) => {
                const value = series.values[pointIndex];
                return (
                  // oxlint-disable-next-line react/no-array-index-key -- series are positional
                  <td key={seriesIndex}>
                    {value === null || value === undefined ? "" : formatChartNumber(value)}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}
