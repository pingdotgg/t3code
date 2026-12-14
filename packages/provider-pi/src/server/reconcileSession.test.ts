import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import { classifyPiRecoverySession } from "./reconcileSession.ts";

const startedAtMs = Date.parse("2026-12-14T12:00:00.000Z");
const at = (offsetMs: number) => DateTime.formatIso(DateTime.makeUnsafe(startedAtMs + offsetMs));
const line = (value: unknown) => JSON.stringify(value);
const header = line({ type: "session", version: 3, id: "session" });
const entry = (id: string, parentId: string | null, type: string, fields: object = {}) => ({
  type,
  id,
  parentId,
  timestamp: at(0),
  ...fields,
});
const classify = (contents: string, observedHead = "base") =>
  classifyPiRecoverySession(contents, observedHead, "do the thing", startedAtMs);

describe("classifyPiRecoverySession", () => {
  it("resends an empty new session but holds an unanchored session with messages", () => {
    assert.equal(
      classifyPiRecoverySession(header, null, "do the thing", startedAtMs).kind,
      "not_found",
    );
    const contents = [
      header,
      line(entry("user", null, "message", { message: { role: "user", content: "older" } })),
    ].join("\n");
    assert.equal(
      classifyPiRecoverySession(contents, null, "do the thing", startedAtMs).kind,
      "ambiguous",
    );
  });

  it("returns not_found when the active branch has no matching prompt", () => {
    const contents = [header, line(entry("base", null, "model_change"))].join("\n");
    assert.deepEqual(classify(contents), { kind: "not_found", missingTools: [] });
  });

  it("returns completed for a matching prompt and a final assistant stop", () => {
    const contents = [
      header,
      line(entry("base", null, "model_change")),
      line(
        entry("user", "base", "message", { message: { role: "user", content: "do the thing" } }),
      ),
      line(
        entry("assistant", "user", "message", {
          message: {
            role: "assistant",
            content: [{ type: "text", text: "done" }],
            stopReason: "stop",
          },
        }),
      ),
    ].join("\n");
    assert.deepEqual(classify(contents), { kind: "completed", missingTools: [] });
  });

  it("returns incomplete with names for tool calls that have no results", () => {
    const contents = [
      header,
      line(entry("base", null, "model_change")),
      line(
        entry("user", "base", "message", { message: { role: "user", content: "do the thing" } }),
      ),
      line(
        entry("assistant", "user", "message", {
          message: {
            role: "assistant",
            content: [{ type: "toolCall", id: "call-1", name: "read" }],
          },
        }),
      ),
    ].join("\n");
    assert.deepEqual(classify(contents), { kind: "incomplete", missingTools: ["read (call-1)"] });
  });

  it("requires each tool call result before the final assistant stop", () => {
    const contents = [
      header,
      line(entry("base", null, "model_change")),
      line(
        entry("user", "base", "message", { message: { role: "user", content: "do the thing" } }),
      ),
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
    ].join("\n");
    assert.deepEqual(classify(contents), { kind: "completed", missingTools: [] });
  });

  it("returns ambiguous for malformed JSON and an unreachable observed head", () => {
    assert.equal(classify(`${header}\n{"broken":`).kind, "ambiguous");
    const contents = [header, line(entry("leaf", null, "model_change"))].join("\n");
    assert.equal(classify(contents, "missing").kind, "ambiguous");
  });

  it("does not match an identical prompt older than the recovery window", () => {
    const oldUser = {
      ...entry("old-user", "base", "message", {
        message: { role: "user", content: "do the thing" },
      }),
      timestamp: at(-6_000),
    };
    const contents = [header, line(entry("base", null, "model_change")), line(oldUser)].join("\n");
    assert.deepEqual(classify(contents), { kind: "not_found", missingTools: [] });
  });

  it("holds an identical earlier prompt inside the clock-skew window", () => {
    const oldUser = {
      ...entry("old-user", "base", "message", {
        message: { role: "user", content: "do the thing" },
      }),
      timestamp: at(-1_000),
    };
    const contents = [header, line(entry("base", null, "model_change")), line(oldUser)].join("\n");
    assert.equal(classify(contents).kind, "ambiguous");
  });

  it("holds when more than one recent prompt matches", () => {
    const contents = [
      header,
      line(entry("base", null, "model_change")),
      line(entry("one", "base", "message", { message: { role: "user", content: "do the thing" } })),
      line(entry("two", "one", "message", { message: { role: "user", content: "do the thing" } })),
    ].join("\n");
    assert.equal(classify(contents).kind, "ambiguous");
  });

  it("does not consider an unanswered tool call complete even with a stop record", () => {
    const contents = [
      header,
      line(entry("base", null, "model_change")),
      line(
        entry("user", "base", "message", { message: { role: "user", content: "do the thing" } }),
      ),
      line(
        entry("assistant", "user", "message", {
          message: {
            role: "assistant",
            content: [{ type: "toolCall", id: "call-1", name: "read" }],
            stopReason: "stop",
          },
        }),
      ),
    ].join("\n");
    assert.deepEqual(classify(contents), { kind: "incomplete", missingTools: ["read (call-1)"] });
  });

  it("holds when another recent user message could be a transformed prompt", () => {
    const contents = [
      header,
      line(entry("base", null, "model_change")),
      line(entry("other", "base", "message", { message: { role: "user", content: "different" } })),
    ].join("\n");
    assert.equal(classify(contents).kind, "ambiguous");
  });

  it("does not attribute a later user's response to the matched prompt", () => {
    const contents = [
      header,
      line(entry("base", null, "model_change")),
      line(
        entry("user", "base", "message", { message: { role: "user", content: "do the thing" } }),
      ),
      line(entry("next", "user", "message", { message: { role: "user", content: "next" } })),
      line(
        entry("final", "next", "message", {
          message: {
            role: "assistant",
            content: [{ type: "text", text: "done" }],
            stopReason: "stop",
          },
        }),
      ),
    ].join("\n");
    assert.equal(classify(contents).kind, "ambiguous");
  });

  it("holds a final stop with only thinking", () => {
    const contents = [
      header,
      line(entry("base", null, "model_change")),
      line(
        entry("user", "base", "message", { message: { role: "user", content: "do the thing" } }),
      ),
      line(
        entry("final", "user", "message", {
          message: {
            role: "assistant",
            content: [{ type: "thinking", thinking: "thinking" }],
            stopReason: "stop",
          },
        }),
      ),
    ].join("\n");
    assert.equal(classify(contents).kind, "incomplete");
  });

  it("holds when recent assistant activity exists without a matching prompt", () => {
    const contents = [
      header,
      line(entry("base", null, "model_change")),
      line(
        entry("assistant", "base", "message", {
          message: {
            role: "assistant",
            content: [{ type: "text", text: "working" }],
            stopReason: "stop",
          },
        }),
      ),
    ].join("\n");
    assert.equal(classify(contents).kind, "ambiguous");
  });

  it("does not treat a tool result after the final stop as settled", () => {
    const contents = [
      header,
      line(entry("base", null, "model_change")),
      line(
        entry("user", "base", "message", { message: { role: "user", content: "do the thing" } }),
      ),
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
    ].join("\n");
    assert.equal(classify(contents).kind, "incomplete");
  });
});
