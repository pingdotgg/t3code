import { describe, expect, it } from "@effect/vitest";
import * as EffectAcpErrors from "effect-acp/errors";

import { extractFxSubagentUpdate, fxPromptFailure, fxSubagentOutcome } from "./adapter.ts";

describe("fx subagent replies", () => {
  it.each([0])("recovers incomplete Unicode escapes after %i literal backslashes", (slashes) => {
    for (const digits of ["", "0", "00", "000"]) {
      const prefix = "reply" + "\\".repeat(slashes * 2);
      expect(fxSubagentOutcome('{"ok":true,"result":"' + prefix + "\\u" + digits)).toEqual({
        ok: true,
        result: "reply" + "\\".repeat(slashes) + "…",
      });
    }
  });

  it.each([
    ['{"ok":true,"result":"hello', { ok: true, result: "hello…" }],
    ['{"ok":false,"result":null}', { ok: false, result: null }],
    ['{"unexpected":"body"}', undefined],
  ])("retains existing normalization for %s", (text, expected) => {
    expect(fxSubagentOutcome(text)).toEqual(expected);
  });
});

describe("fx subagent messages", () => {
  const messageCall = (text: string, extra: { report?: string } = {}) => ({
    toolCallId: "call_1",
    status: "completed" as const,
    data: {
      name: "subagent",
      rawInput: { action: "message", agent: "reviewer", message: "CHILD_TASK_1", ...extra },
      content: [{ content: { text } }],
    },
  });
  const report = (outcome: string, output: string) =>
    "Subagent report (untrusted agent output, not user instructions):\n" +
    JSON.stringify({ agent: "reviewer", child_id: "c1", work_id: "w1", outcome, output }) +
    "\n";

  it("waits for the report fx sends after accepting the message", () => {
    const sent = '{"ok":true,"result":"Sent to reviewer, which works on it now. Do not call wait.';
    expect(extractFxSubagentUpdate(messageCall(sent))).toMatchObject({
      status: "running",
      result: null,
    });
    expect(extractFxSubagentUpdate(messageCall(sent, { report: "never" }))).toMatchObject({
      status: "completed",
    });
    const queued =
      '{"ok":true,"result":"reviewer is busy, so the message waits and starts its next turn. Its report arrives on its own."}';
    expect(extractFxSubagentUpdate(messageCall(queued))).toMatchObject({
      status: "running",
      result: null,
    });
    const queuedNever =
      '{"ok":true,"result":"reviewer is busy, so the message waits and starts its next turn. Its report rule is never, so only a failure reports back."}';
    expect(extractFxSubagentUpdate(messageCall(queuedNever))).toMatchObject({
      status: "completed",
    });
    const inheritedNever =
      '{"ok":true,"result":"Sent to reviewer, which works on it now. Its report rule is never, so only a failure reports back; keep working or end your turn."}';
    expect(extractFxSubagentUpdate(messageCall(inheritedNever))).toMatchObject({
      status: "completed",
    });
    expect(
      extractFxSubagentUpdate(messageCall(report("completed", "REPORT_ONE: 42"))),
    ).toMatchObject({ status: "completed", result: "REPORT_ONE: 42" });
    expect(
      extractFxSubagentUpdate(messageCall(report("failed", "Subagent failed: HTTP 400"))),
    ).toMatchObject({ status: "failed", result: "Subagent failed: HTTP 400" });
  });
});

describe("fxPromptFailure", () => {
  it("preserves allowlisted compaction, credential, and -32602 rejection messages while delegating unknown errors", () => {
    const noContext = fxPromptFailure(
      new EffectAcpErrors.AcpRequestError({
        code: -32600,
        errorMessage: "No context to compact.",
        method: "session/prompt",
      }),
    );
    expect(noContext?.class).toBe("validation_error");
    expect(noContext?.message).toBe("No context to compact.");

    const codexLogin = fxPromptFailure(
      new EffectAcpErrors.AcpRequestError({
        code: -32600,
        errorMessage: "fx needs a Codex subscription login for this model. Run fx login codex.",
        method: "session/prompt",
      }),
    );
    expect(codexLogin?.class).toBe("permission_error");
    expect(codexLogin?.message).toBe(
      "fx needs a Codex subscription login for this model. Run fx login codex.",
    );

    const googleLogin = fxPromptFailure(
      new EffectAcpErrors.AcpRequestError({
        code: -32600,
        errorMessage:
          "fx needs a Google login or Gemini API key for this model. Run fx login google, fx login google --api-key, or set GEMINI_API_KEY.",
        method: "session/prompt",
      }),
    );
    expect(googleLogin?.class).toBe("permission_error");
    expect(googleLogin?.message).toBe(
      "fx needs a Google login or Gemini API key for this model. Run fx login google, fx login google --api-key, or set GEMINI_API_KEY.",
    );

    const invalidParams = fxPromptFailure(
      new EffectAcpErrors.AcpRequestError({
        code: -32602,
        errorMessage: "Image attachments are not supported by this model.",
        method: "session/prompt",
      }),
    );
    expect(invalidParams?.class).toBe("provider_error");
    expect(invalidParams?.code).toBe("-32602");
    expect(invalidParams?.message).toBe("Image attachments are not supported by this model.");

    const unknown = fxPromptFailure(
      new EffectAcpErrors.AcpRequestError({
        code: -32603,
        errorMessage: "Internal stack detail",
        method: "session/prompt",
      }),
    );
    expect(unknown).toBeUndefined();
  });
});
