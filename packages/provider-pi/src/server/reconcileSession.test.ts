import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import { classifyPiRecoverySession, type PiRecoveryClassification } from "./reconcileSession.ts";

const startedAtMs = Date.parse("2026-12-14T12:00:00.000Z");
const at = (offsetMs: number) => DateTime.formatIso(DateTime.makeUnsafe(startedAtMs + offsetMs));
const line = (value: unknown) => JSON.stringify(value);
const header = line({ type: "session", version: 3, id: "session" });
const session = (...lines: string[]) => [header, ...lines].join("\n");
const entry = (id: string, parentId: string | null, type: string, fields: object = {}) => ({
  type,
  id,
  parentId,
  timestamp: at(0),
  ...fields,
});
const base = line(entry("base", null, "model_change"));
const userMessage = (id: string, parentId: string, content: string, timestamp = at(0)) =>
  line({ ...entry(id, parentId, "message", { message: { role: "user", content } }), timestamp });
const outcome = (kind: PiRecoveryClassification["kind"], missingTools: string[] = []) => ({
  kind,
  missingTools,
});

type Row = {
  readonly name: string;
  readonly contents: string;
  readonly observedHead?: string | null;
  readonly expected: PiRecoveryClassification;
};

const rows: ReadonlyArray<Row> = [
  { name: "malformed JSON", contents: `${header}\n{"broken":`, expected: outcome("ambiguous") },
  {
    name: "observed head missing from the file",
    contents: session(base),
    observedHead: "missing",
    expected: outcome("ambiguous"),
  },
  {
    name: "empty session with no observed head",
    contents: header,
    observedHead: null,
    expected: outcome("not_found"),
  },
  {
    name: "message in a session with no observed head",
    contents: session(
      line(entry("user", null, "message", { message: { role: "user", content: "older" } })),
    ),
    observedHead: null,
    expected: outcome("ambiguous"),
  },
  {
    name: "earlier identical prompt older than the recovery window",
    contents: session(base, userMessage("old-user", "base", "do the thing", at(-6_000))),
    expected: outcome("ambiguous"),
  },
  {
    name: "identical prompt inside the clock-skew window",
    contents: session(base, userMessage("old-user", "base", "do the thing", at(-1_000))),
    expected: outcome("ambiguous"),
  },
  {
    name: "two identical recent prompts",
    contents: session(
      base,
      userMessage("one", "base", "do the thing"),
      userMessage("two", "one", "do the thing"),
    ),
    expected: outcome("ambiguous"),
  },
  {
    name: "other recent user message",
    contents: session(base, userMessage("other", "base", "different")),
    expected: outcome("ambiguous"),
  },
  {
    name: "recent assistant activity without a prompt",
    contents: session(
      base,
      line(
        entry("assistant", "base", "message", {
          message: {
            role: "assistant",
            content: [{ type: "text", text: "working" }],
            stopReason: "stop",
          },
        }),
      ),
    ),
    expected: outcome("ambiguous"),
  },
  {
    name: "later user message after the matched prompt",
    contents: session(
      base,
      userMessage("user", "base", "do the thing"),
      userMessage("next", "user", "next"),
      line(
        entry("final", "next", "message", {
          message: {
            role: "assistant",
            content: [{ type: "text", text: "done" }],
            stopReason: "stop",
          },
        }),
      ),
    ),
    expected: outcome("ambiguous"),
  },
  {
    name: "tool call answered before the final stop",
    contents: session(
      base,
      userMessage("user", "base", "do the thing"),
      line(
        entry("call", "user", "message", {
          message: {
            role: "assistant",
            content: [{ type: "toolCall", id: "call-1", name: "read" }],
            stopReason: "toolUse",
          },
        }),
      ),
      line(
        entry("result", "call", "message", {
          message: {
            role: "toolResult",
            toolCallId: "call-1",
            content: [{ type: "text", text: "ok" }],
          },
        }),
      ),
      line(
        entry("final", "result", "message", {
          message: {
            role: "assistant",
            content: [{ type: "text", text: "done" }],
            stopReason: "stop",
          },
        }),
      ),
    ),
    expected: outcome("completed"),
  },
  {
    name: "unanswered tool call",
    contents: session(
      base,
      userMessage("user", "base", "do the thing"),
      line(
        entry("assistant", "user", "message", {
          message: {
            role: "assistant",
            content: [{ type: "toolCall", id: "call-1", name: "read" }],
          },
        }),
      ),
    ),
    expected: outcome("incomplete", ["read (call-1)"]),
  },
  {
    name: "tool result after the final stop",
    contents: session(
      base,
      userMessage("user", "base", "do the thing"),
      line(
        entry("call", "user", "message", {
          message: {
            role: "assistant",
            content: [{ type: "toolCall", id: "call-1", name: "write" }],
            stopReason: "toolUse",
          },
        }),
      ),
      line(
        entry("stop", "call", "message", {
          message: {
            role: "assistant",
            content: [{ type: "text", text: "done" }],
            stopReason: "stop",
          },
        }),
      ),
      line(
        entry("result", "stop", "message", {
          message: { role: "toolResult", toolCallId: "call-1", content: [] },
        }),
      ),
    ),
    expected: outcome("incomplete"),
  },
  {
    name: "sibling of the matched prompt hidden by a later branch",
    contents: session(
      base,
      userMessage("user", "base", "do the thing"),
      line(
        entry("call", "user", "message", {
          message: {
            role: "assistant",
            content: [{ type: "toolCall", id: "call-1", name: "write" }],
          },
        }),
      ),
      line(entry("summary", "base", "branch_summary", { summary: "abandoned" })),
    ),
    expected: outcome("ambiguous"),
  },
  {
    name: "entry without a type carrying the prompt",
    contents: session(
      base,
      line({
        id: "user",
        parentId: "base",
        timestamp: at(0),
        message: { role: "user", content: "do the thing" },
      }),
    ),
    expected: outcome("ambiguous"),
  },
  {
    name: "message entry without a role",
    contents: session(
      base,
      line(entry("user", "base", "message", { message: { content: "do the thing" } })),
    ),
    expected: outcome("ambiguous"),
  },
  {
    name: "first prompt completed with no observed head",
    contents: session(
      base,
      userMessage("user", "base", "do the thing"),
      line(
        entry("final", "user", "message", {
          message: {
            role: "assistant",
            content: [{ type: "text", text: "done" }],
            stopReason: "stop",
          },
        }),
      ),
    ),
    observedHead: null,
    expected: outcome("completed"),
  },
  {
    name: "other recent message with no observed head",
    contents: session(base, userMessage("other", "base", "different")),
    observedHead: null,
    expected: outcome("ambiguous"),
  },
  {
    name: "two roots with no observed head",
    contents: session(
      base,
      userMessage("user", "base", "do the thing"),
      line(entry("other-root", null, "model_change")),
    ),
    observedHead: null,
    expected: outcome("ambiguous"),
  },
];

describe("classifyPiRecoverySession", () => {
  it.each(rows)("$name", ({ contents, observedHead = "base", expected }) => {
    assert.deepEqual(
      classifyPiRecoverySession(contents, observedHead, "do the thing", startedAtMs),
      expected,
    );
  });
});
