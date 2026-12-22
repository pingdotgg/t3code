export interface Row {
  readonly case: string;
  readonly arm: string;
  readonly sample: number;
  /** Whether the agent had the note from the start. */
  readonly given: boolean;
  readonly problems: ReadonlyArray<string>;
  readonly searches: ReadonlyArray<string>;
  readonly toolCalls: number;
  readonly usd: number;
  readonly seconds: number;
}

const mean = (values: ReadonlyArray<number>) =>
  values.reduce((total, value) => total + value, 0) / Math.max(1, values.length);

/** Runs done right per case and arm, then what each arm cost over all cases. */
export const summarize = (rows: ReadonlyArray<Row>) => {
  const arms = [...new Set(rows.map((row) => row.arm))].sort();
  const table = (label: string, cell: (own: ReadonlyArray<Row>) => string, own = rows) =>
    `| ${[label, ...arms.map((arm) => cell(own.filter((row) => row.arm === arm)))].join(" | ")} |`;
  const passed = (own: ReadonlyArray<Row>) =>
    `${own.filter((row) => row.problems.length === 0).length}/${own.length}`;
  return [
    table("case", (own) => own[0]?.arm ?? ""),
    `|${" --- |".repeat(arms.length + 1)}`,
    ...[...new Set(rows.map((row) => row.case))].sort().map((id) =>
      table(
        id,
        passed,
        rows.filter((row) => row.case === id),
      ),
    ),
    table("**all**", passed),
    table(
      "searched",
      (own) => `${own.filter((row) => row.searches.length > 0).length}/${own.length}`,
    ),
    table("tool calls", (own) => mean(own.map((row) => row.toolCalls)).toFixed(1)),
    table("seconds", (own) => mean(own.map((row) => row.seconds)).toFixed(0)),
    table("US cents", (own) => mean(own.map((row) => row.usd * 100)).toFixed(1)),
  ].join("\n");
};
