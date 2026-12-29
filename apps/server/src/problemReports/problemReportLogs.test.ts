import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import {
  LOGS_MAX_BYTES,
  problemSignature,
  projectLogFile,
  type LogWindow,
} from "./problemReportLogs.ts";

const encodedBytes = (text: string) => new TextEncoder().encode(JSON.stringify(text)).length;

const window: LogWindow = { from: 1_000_000, to: 2_000_000 };
const nanos = (ms: number) => `${BigInt(ms) * 1_000_000n}`;
const span = (fields: Record<string, unknown>) =>
  JSON.stringify({
    type: "effect-span",
    name: "Thread.send",
    startTimeUnixNano: nanos(1_500_000),
    durationMs: 250,
    exit: { _tag: "Success" },
    attributes: { "thread.id": "thread-secret-id", path: "/Users/someone/project" },
    events: [{ name: "log", attributes: { message: "prompt text" } }],
    ...fields,
  });

describe("projectLogFile", () => {
  it("keeps only allow-listed span fields", () => {
    const [line] = projectLogFile("server.trace.ndjson", span({}), window, []).lines;
    expect(JSON.parse(line!)).toEqual({
      t: 1_500_000,
      span: "Thread.send",
      ms: 250,
      exit: "Success",
    });
  });

  it("scrubs a failure's cause and keeps its error tag", () => {
    const cause =
      "HttpClientError: StatusCode error (401 POST https://user:pw@example.com/v1?token=abc) at /Users/someone/x.ts sk-abcdefghijklmnop";
    const [line] = projectLogFile(
      "server.trace.ndjson",
      span({ exit: { _tag: "Failure", cause } }),
      window,
      ["someone"],
    ).lines;
    const projected = JSON.parse(line!);
    expect(projected.error).toBe("HttpClientError");
    expect(projected.cause).not.toContain("pw@");
    expect(projected.cause).not.toContain("token=abc");
    expect(projected.cause).not.toContain("/Users/someone");
    expect(projected.cause).not.toContain("sk-abcdefghijklmnop");
    expect(line).not.toContain("thread-secret-id");
    expect(line).not.toContain("prompt text");
  });

  it("drops quick successful spans and spans outside the window, counting the quick ones", () => {
    const text = [
      span({ durationMs: 2 }),
      span({ startTimeUnixNano: nanos(500_000) }),
      span({ startTimeUnixNano: nanos(2_500_000) }),
      "not json",
      span({}),
    ].join("\n");
    const projected = projectLogFile("server.trace.ndjson", text, window, []);
    expect(projected.lines).toHaveLength(1);
    expect(projected.droppedQuick).toBe(1);
  });

  it("keeps numeric stall fields and drops the rest", () => {
    const text = JSON.stringify({
      time: DateTime.formatIso(DateTime.makeUnsafe(1_500_000)),
      delayMaxMs: 2148,
      rssMb: 723,
      note: "/Users/someone",
    });
    const [line] = projectLogFile("event-loop-stalls.ndjson", text, window, []).lines;
    expect(JSON.parse(line!)).toEqual({ t: 1_500_000, delayMaxMs: 2148, rssMb: 723 });
  });

  it("keeps renderer events without tab ids", () => {
    const text = JSON.stringify({
      timestampUnixMs: 1_500_000,
      event: "render-process-gone",
      surface: "main",
      tabId: '["thread:project:secret"]',
      reason: "oom",
      exitCode: 133,
      memory: { workingSetBytes: 10, peakWorkingSetBytes: 20, kind: "x", sampledAtUnixMs: 1 },
    });
    const [line] = projectLogFile("renderer-history.ndjson", text, window, []).lines;
    expect(JSON.parse(line!)).toEqual({
      t: 1_500_000,
      event: "render-process-gone",
      surface: "main",
      reason: "oom",
      exitCode: 133,
      workingSetBytes: 10,
      peakWorkingSetBytes: 20,
    });
  });

  it("keeps the newest lines when over its share", () => {
    const text = Array.from({ length: 5000 }, (_, index) =>
      span({ startTimeUnixNano: nanos(1_000_001 + index), name: `span-${index}` }),
    ).join("\n");
    const projected = projectLogFile("server.trace.ndjson", text, window, [], 2000);
    expect(encodedBytes(projected.lines.join("\n"))).toBeLessThanOrEqual(2000);
    expect(projected.lines.at(-1)).toContain("span-4999");
    expect(projected.cut).toBe(true);
  });

  it("measures its share as the bytes the lines take inside the JSON body", () => {
    // Quotes double when the excerpt is a JSON string, and non-ASCII takes several bytes.
    const text = Array.from({ length: 2000 }, (_, index) =>
      span({ startTimeUnixNano: nanos(1_000_001 + index), name: `ü"é" ${index}` }),
    ).join("\n");
    const projected = projectLogFile("server.trace.ndjson", text, window, [], 4000);
    expect(projected.cut).toBe(true);
    expect(encodedBytes(projected.lines.join("\n"))).toBeLessThanOrEqual(4000);
    // Room for the rest of the report inside TruSphere's 1 MB JSON limit.
    expect(LOGS_MAX_BYTES).toBeLessThanOrEqual(900 * 1024);
  });
});

describe("problemSignature", () => {
  const crash = {
    process: "renderer" as const,
    reason: "crashed",
    exitCode: 1,
    frames: ["apps/web/src/a.ts:10", "apps/web/src/b.ts:20"],
  };

  it("is the same across line numbers and exit codes", () => {
    const moved = {
      ...crash,
      exitCode: 2,
      frames: ["apps/web/src/a.ts:11", "apps/web/src/b.ts:99"],
    };
    expect(problemSignature("crash", crash)).toBe(problemSignature("crash", moved));
    expect(problemSignature("crash", crash)).toMatch(/^[0-9a-f]{32}$/);
  });

  it("differs by function file, reason and kind", () => {
    const base = problemSignature("crash", crash);
    expect(problemSignature("crash", { ...crash, frames: ["apps/web/src/c.ts:10"] })).not.toBe(
      base,
    );
    expect(problemSignature("crash", { ...crash, reason: "oom" })).not.toBe(base);
    expect(problemSignature("hang", crash)).not.toBe(base);
  });

  it("is null for manual reports", () => {
    expect(problemSignature("manual", null)).toBeNull();
  });
});
