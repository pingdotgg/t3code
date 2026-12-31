import { describe, expect, it } from "vite-plus/test";

import { validatePromptSecretsValues } from "./promptSecrets.logic.ts";

describe("validatePromptSecretsValues", () => {
  it("returns undefined when no fields are requested or the prompt was cancelled", () => {
    expect(validatePromptSecretsValues(0, [])).toBeUndefined();
    expect(validatePromptSecretsValues(1, undefined)).toBeUndefined();
  });

  it("rejects empty or whitespace-only values", () => {
    expect(validatePromptSecretsValues(1, [""])).toBeUndefined();
    expect(validatePromptSecretsValues(1, ["   \t\n"])).toBeUndefined();
    expect(validatePromptSecretsValues(2, ["valid-user", "   "])).toBeUndefined();
  });

  it("rejects mismatched result lengths", () => {
    expect(validatePromptSecretsValues(2, ["only-one"])).toBeUndefined();
    expect(validatePromptSecretsValues(1, ["one", "two"])).toBeUndefined();
  });

  it("preserves exact non-blank secret values in field order", () => {
    expect(validatePromptSecretsValues(2, ["  padded-secret  ", "token-123"])).toEqual([
      "  padded-secret  ",
      "token-123",
    ]);
  });
});
