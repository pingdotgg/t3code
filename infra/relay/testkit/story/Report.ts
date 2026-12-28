import * as Schema from "effect/Schema";

import * as Match from "./Match.ts";

export const StepReport = Schema.Struct({
  step: Schema.Number,
  kind: Schema.String,
  status: Schema.Literals(["passed", "failed", "not-run"]),
  summary: Schema.String,
});
export type StepReport = typeof StepReport.Type;

export class StoryFailure extends Schema.TaggedError<StoryFailure>()("StoryFailure", {
  step: Schema.Number,
  message: Schema.String,
  reason: Schema.String,
  steps: Schema.Array(StepReport),
}) {}

/** A step's assertion or action failed; the runner attaches the step number and trace. */
export class StepFailed extends Schema.TaggedError<StepFailed>()("StepFailed", {
  message: Schema.String,
  expected: Schema.optional(Schema.String),
  actual: Schema.optional(Schema.String),
  label: Schema.optional(Schema.String),
  detail: Schema.optional(Schema.String),
}) {}

export interface RecordedExchange {
  readonly method: string;
  readonly path: string;
  readonly status: number;
}

export const renderReport = (input: {
  readonly failure: StepFailed;
  readonly steps: ReadonlyArray<StepReport>;
  readonly exchanges: ReadonlyArray<RecordedExchange>;
  readonly boundaryCalls: ReadonlyArray<string>;
}): string => {
  const { failure } = input;
  const width = String(Math.max(input.steps.length, 1)).length;
  const lines: Array<string> = [];
  for (const step of input.steps) {
    const mark = step.status === "passed" ? "✓" : step.status === "failed" ? "✗" : " ";
    const head = `  ${mark} ${String(step.step).padStart(width)} ${step.kind.padEnd(11)} `;
    const indent = " ".repeat(head.length);
    if (step.status !== "failed") {
      lines.push(head + step.summary);
      continue;
    }
    if (failure.expected !== undefined && failure.actual !== undefined) {
      const label = failure.label === undefined ? "" : `${failure.label}: `;
      lines.push(`${head}${label}expected ${failure.expected}`);
      lines.push(`${indent}${" ".repeat(label.length)}got      ${failure.actual}`);
    } else {
      lines.push(`${head}${step.summary}`);
    }
    if (failure.detail !== undefined) lines.push(indent + failure.detail);
  }
  if (input.exchanges.length > 0) {
    lines.push("  recent http exchanges");
    for (const exchange of input.exchanges.slice(-8)) {
      lines.push(`    ${exchange.method} ${Match.clip(exchange.path, 96)} → ${exchange.status}`);
    }
  }
  if (input.boundaryCalls.length > 0) {
    lines.push("  recent boundary calls");
    for (const call of input.boundaryCalls.slice(-10)) {
      lines.push(`    ${Match.clip(call, 112)}`);
    }
  }
  return lines.join("\n");
};
