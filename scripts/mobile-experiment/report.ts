/** Turns the runs of an experiment into an answer per phone model. */
import type { Sample } from "./samples.ts";
import { compare, levelFor, type Comparison } from "./stats.ts";

export interface Run {
  readonly arm: "a" | "b";
  /** Runs of one pair are compared with each other. */
  readonly pair: number;
  readonly phone: string;
  readonly model: string;
  readonly celsius: number | null;
  readonly sample: Sample;
}

export interface Plan {
  readonly a: string;
  readonly b: string;
  readonly scenario: string;
  /** The time that decides the answer and when to stop. */
  readonly metric: string;
  readonly worthwhile: number;
  readonly looks: ReadonlyArray<number>;
}

export interface Group {
  readonly model: string;
  readonly phones: number;
  readonly answer: Comparison | null;
  readonly metrics: Readonly<Record<string, Comparison>>;
  readonly runs: ReadonlyArray<Run>;
}

/** A pair counts once both of its runs are there. */
function pairUp(runs: ReadonlyArray<Run>) {
  const pairs = Map.groupBy(runs, (run) => `${run.phone} ${run.pair}`);
  return [...pairs.values()].flatMap((pair) => {
    const a = pair.find((run) => run.arm === "a");
    const b = pair.find((run) => run.arm === "b");
    return a === undefined || b === undefined ? [] : [{ a, b }];
  });
}

export function analyze(plan: Plan, runs: ReadonlyArray<Run>): Group[] {
  return [...Map.groupBy(runs, (run) => run.model)].map(([model, all]) => {
    const pairs = pairUp(all);
    const names = new Set(pairs.flatMap(({ a }) => Object.keys(a.sample.times)));
    const metrics = Object.fromEntries(
      [...names].flatMap((name) => {
        const values = pairs.flatMap(({ a, b }) => {
          const [left, right] = [a.sample.times[name], b.sample.times[name]];
          return left === undefined || right === undefined ? [] : [{ a: left, b: right }];
        });
        return values.length === 0
          ? []
          : [[name, compare(values, levelFor(plan.looks), plan.worthwhile)] as const];
      }),
    );
    return {
      model,
      phones: new Set(all.map((run) => run.phone)).size,
      answer: metrics[plan.metric] ?? null,
      metrics,
      runs: pairs.flatMap(({ a, b }) => [a, b]),
    };
  });
}

const ms = (value: number) => (Number.isFinite(value) ? String(Math.round(value)) : "?");
const signed = (value: number) => (value > 0 ? `+${ms(value)}` : ms(value));
const ANSWERS = {
  faster: "B is faster",
  slower: "B is slower",
  same: "No meaningful difference",
  "not enough evidence": "Inconclusive",
};

export function markdown(
  plan: Plan,
  groups: ReadonlyArray<Group>,
  discarded: ReadonlyArray<string>,
  errors: ReadonlyArray<string>,
): string {
  const lines = [
    `# ${plan.scenario}: A \`${plan.a}\` vs B \`${plan.b}\``,
    "",
    ...(errors.length === 0 ? [] : [`**INVALID. Discard these results.** ${errors.join(" ")}`, ""]),
    `Deciding time: ${plan.metric}. All times are in ms. A negative difference means B is faster. Smallest meaningful difference: ${plan.worthwhile} ms. Invalid pairs discarded: ${discarded.length}${discarded.length === 0 ? "" : ` (${[...new Set(discarded)].join("; ")})`}.`,
    "The 95% interval is valid only for the deciding time. Other rows are hints and can differ by chance.",
  ];
  for (const { model, phones, answer, metrics, runs } of groups) {
    const side = (arm: "a" | "b") => runs.filter((run) => run.arm === arm);
    const total = (arm: "a" | "b", read: (sample: Sample) => number) =>
      side(arm).reduce((sum, run) => sum + read(run.sample), 0);
    const hits = (arm: "a" | "b") =>
      `${total(arm, (sample) => sample.configHits)}/${total(arm, (sample) => sample.configHits + sample.configMisses)}`;
    const each = (arm: "a" | "b", read: (sample: Sample) => number) =>
      (total(arm, read) / Math.max(1, side(arm).length)).toFixed(0);
    const never = (arm: "a" | "b") =>
      side(arm).filter((run) => run.sample.missing.includes(plan.metric)).length;
    const celsius = runs.flatMap((run) => (run.celsius === null ? [] : [run.celsius]));
    lines.push(
      "",
      `## ${model}${phones > 1 ? ` (${phones} phones)` : ""}: ${answer === null ? "No complete pairs" : ANSWERS[answer.verdict]}`,
      "",
      ...(answer === null
        ? []
        : [
            `Difference (B - A): ${signed(answer.difference)} ms. 95% interval: ${signed(answer.low)} to ${signed(answer.high)} ms. Pairs: ${answer.pairs}.`,
            "",
          ]),
      "| Metric | A median | B median | B - A (95% interval) | A p90 | B p90 | p90 B - A (approx. interval) |",
      "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
      ...Object.entries(metrics).map(
        ([name, row]) =>
          `| ${name} | ${ms(row.medianA)} | ${ms(row.medianB)} | ${signed(row.difference)} (${signed(row.low)} to ${signed(row.high)}) | ${ms(row.tailA)} | ${ms(row.tailB)} | ${signed(row.tailLow)} to ${signed(row.tailHigh)} |`,
      ),
      "",
      `- Config cache hits: A ${hits("a")}, B ${hits("b")}.`,
      `- Average per run: requests A ${each("a", (sample) => sample.requests)}, B ${each("b", (sample) => sample.requests)}. kB received A ${each("a", (sample) => sample.kilobytes)}, B ${each("b", (sample) => sample.kilobytes)}.`,
      `- T3 versions on machines: ${[...new Set(runs.flatMap((run) => Object.values(run.sample.versions)))].join(", ") || "unknown"}.`,
      ...(celsius.length === 0
        ? []
        : [`- Battery temperature: ${Math.min(...celsius)} to ${Math.max(...celsius)} °C.`]),
      ...(never("a") + never("b") === 0
        ? []
        : [
            `- **Runs where ${plan.metric} did not happen: A ${never("a")}, B ${never("b")}.** A missed event counts as the full wait.`,
          ]),
    );
  }
  return `${lines.join("\n")}\n`;
}
