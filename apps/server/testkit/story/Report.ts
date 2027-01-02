import type { QuiescenceSnapshot } from "@t3tools/shared/Quiescence";
import * as Schema from "effect/Schema";

import { clip, summarize } from "./Match.ts";
import { describeOp } from "./ProviderOps.ts";
import type { Step } from "./Step.ts";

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
  events: Schema.Record(Schema.String, Schema.Array(Schema.String)),
}) {}

/** A step's assertion or action failed; the runner attaches the step number. */
export class StepFailed extends Schema.TaggedError<StepFailed>()("StepFailed", {
  message: Schema.String,
  expected: Schema.optional(Schema.String),
  actual: Schema.optional(Schema.String),
  label: Schema.optional(Schema.String),
  detail: Schema.optional(Schema.String),
}) {}

export const describeStep = (step: Step): string => {
  switch (step._tag) {
    case "When":
      return step.commands.map((command) => `${command.threadId}: ${command.label}`).join(" + ");
    case "Rejected":
      return step.message === undefined
        ? step.errorTag
        : `${step.errorTag} ${String(step.message)}`;
    case "Call":
      return `${describeOp(step.op)}${step.args === undefined ? "" : ` ${summarize(step.args)}`}`;
    case "Answer":
      return `${describeOp(step.op)} → ${step.summary}`;
    case "Emit":
      return `${step.event.threadId}: ${step.event.label}`;
    case "SeedEvents":
      return `${step.threadId} persisted events`;
    case "Projection":
      return step.threadId;
    case "Shell":
      return `${step.threadId} shell`;
    case "Events":
      return `${step.threadId} events`;
    case "Runs":
      return `${step.threadId}: [${step.expected.join(", ")}]`;
    case "Absent":
      return `${step.threadId} absent`;
    case "BrowserFocus":
      return `${step.threadId} focus=${String(step.expected)}`;
    case "FailWrites":
      return step.failing ? "event writes fail" : "event writes work again";
    case "CloseSession":
      return `${step.threadId} session closed by T3 Code`;
    case "ResumeQueuedRuns":
      return "resumeQueuedRuns";
    case "Advance":
      return `+${typeof step.by === "string" ? step.by : String(step.by)}`;
    case "Reconcile":
      return step.abortInFlightCalls ? `${step.trigger} (abort in-flight calls)` : step.trigger;
    case "RestartWhileLocked":
      return `restart with ${step.events.length} provider events waiting for the database`;
  }
};

export const renderReport = (input: {
  readonly failure: StepFailed;
  /** Unset when an end-of-story check failed after every step passed. */
  readonly failedStep: number | undefined;
  readonly steps: ReadonlyArray<StepReport>;
  readonly events: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly pendingCalls: ReadonlyArray<string>;
  readonly quiescence: QuiescenceSnapshot;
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
  if (input.failedStep === undefined) {
    const head = `  ✗ ${" ".repeat(width)} ${"end".padEnd(11)} `;
    const [first, ...rest] = failure.message.split("\n");
    lines.push(head + (first ?? ""));
    for (const line of rest) lines.push(" ".repeat(head.length) + line);
  }
  lines.push("  events so far");
  const streams = Object.entries(input.events);
  if (streams.length === 0) lines.push("    nothing");
  for (const [stream, types] of streams) {
    lines.push(`    ${stream}: ${types.length === 0 ? "nothing" : clip(types.join(" → "), 140)}`);
  }
  if (input.pendingCalls.length > 0) {
    lines.push("  pending provider calls");
    for (const call of input.pendingCalls) lines.push(`    ${call}`);
  }
  const { busy, waiting, queued } = input.quiescence;
  lines.push(`  quiescence: busy ${busy}, waiting ${waiting}, queued ${queued}`);
  return lines.join("\n");
};
