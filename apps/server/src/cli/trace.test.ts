import { assert, it } from "@effect/vitest";
import * as Duration from "effect/Duration";

import { makeTraceSpanSummary } from "./trace.ts";

function span(name: string, durationMs: number, endMs: number, exitTag = "Success") {
  return JSON.stringify({
    type: "effect-span",
    name,
    traceId: "trace",
    spanId: "span",
    durationMs,
    endTimeUnixNano: String(BigInt(endMs) * 1_000_000n),
    exit: { _tag: exitTag, cause: "cause" },
  });
}

it("drops spans that ended outside the window and counts unreadable lines", () => {
  const nowMs = Date.UTC(2026, 10, 24);
  const cutoff = BigInt(nowMs) * 1_000_000n - 1n;
  const nextMs = BigInt(nowMs + 1) * 1_000_000n;
  const summarizer = makeTraceSpanSummary({ nowMs, duration: Duration.nanos(1n) });
  [
    span("old", 1, 0),
    JSON.stringify({
      name: "just-before",
      durationMs: 1,
      endTimeUnixNano: String(cutoff - 1n),
    }),
    "",
    "{not json",
    JSON.stringify({ name: "no-duration" }),
    JSON.stringify({ name: "far-future", durationMs: 1, endTimeUnixNano: "9".repeat(22) }),
    JSON.stringify({ name: "blank-end", durationMs: 1, endTimeUnixNano: "" }),
    JSON.stringify({ name: "space-end", durationMs: 1, endTimeUnixNano: "   " }),
    JSON.stringify({ name: "at-cutoff", durationMs: 4, endTimeUnixNano: String(cutoff) }),
    JSON.stringify({ name: "now", durationMs: 2, endTimeUnixNano: String(nextMs - 1n) }),
    JSON.stringify({ name: "next-ms", durationMs: 1, endTimeUnixNano: String(nextMs) }),
  ].forEach(summarizer.addLine);
  const summary = summarizer.finish();

  assert.strictEqual(summary.skippedLineCount, 5);
  assert.deepStrictEqual(
    summary.spans.map((entry) => [entry.name, entry.count]),
    [
      ["at-cutoff", 1],
      ["now", 1],
    ],
  );
});
