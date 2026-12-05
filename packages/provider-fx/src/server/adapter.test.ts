import { describe, expect, it } from "@effect/vitest";
import * as EffectAcpErrors from "effect-acp/errors";

import { fxPromptFailure, fxSubagentOutcome } from "./adapter.ts";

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

describe("fxPromptFailure", () => {
  it("preserves allowlisted compaction and credential messages while suppressing unknown errors", () => {
    const noContext = fxPromptFailure(
      new EffectAcpErrors.AcpRequestError({
        code: -32600,
        errorMessage: "No context to compact.",
        method: "session/prompt",
      }),
    );
    expect(noContext.class).toBe("validation_error");
    expect(noContext.message).toBe("No context to compact.");

    const codexLogin = fxPromptFailure(
      new EffectAcpErrors.AcpRequestError({
        code: -32600,
        errorMessage: "fx needs a Codex subscription login for this model. Run fx login codex.",
        method: "session/prompt",
      }),
    );
    expect(codexLogin.class).toBe("permission_error");
    expect(codexLogin.message).toBe(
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
    expect(googleLogin.class).toBe("permission_error");
    expect(googleLogin.message).toBe(
      "fx needs a Google login or Gemini API key for this model. Run fx login google, fx login google --api-key, or set GEMINI_API_KEY.",
    );

    const unknown = fxPromptFailure(
      new EffectAcpErrors.AcpRequestError({
        code: -32603,
        errorMessage: "Internal stack detail",
        method: "session/prompt",
      }),
    );
    expect(unknown.class).toBe("provider_error");
    expect(unknown.message).not.toContain("Internal stack detail");
  });
});
