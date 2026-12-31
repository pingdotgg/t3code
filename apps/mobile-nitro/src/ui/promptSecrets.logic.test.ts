import { describe, expect, it } from "vite-plus/test";

import { validatePromptSecretsValues } from "./promptSecrets.logic.ts";

describe("validatePromptSecretsValues", () => {
  it("returns undefined when no fields are requested or the prompt was cancelled", () => {
    expect(validatePromptSecretsValues([], [])).toBeUndefined();
    expect(validatePromptSecretsValues([{}], undefined)).toBeUndefined();
  });

  it("rejects empty or whitespace-only required values", () => {
    expect(validatePromptSecretsValues([{}], [""])).toBeUndefined();
    expect(validatePromptSecretsValues([{}], ["   \t\n"])).toBeUndefined();
    expect(validatePromptSecretsValues([{}, {}], ["valid-user", "   "])).toBeUndefined();
    expect(
      validatePromptSecretsValues([{}, { optional: true }], ["", "optional-only"]),
    ).toBeUndefined();
  });

  it("allows blank optional fields once every required field and at least one field has a value", () => {
    expect(validatePromptSecretsValues([{}, { optional: true }], ["required-token", ""])).toEqual([
      "required-token",
      "",
    ]);
    expect(
      validatePromptSecretsValues([{}, { optional: true }], ["required-token", "   "]),
    ).toEqual(["required-token", "   "]);
    expect(
      validatePromptSecretsValues([{ optional: true }, { optional: true }], ["", "filled"]),
    ).toEqual(["", "filled"]);
    expect(
      validatePromptSecretsValues([{ optional: true }, { optional: true }], ["", "   "]),
    ).toBeUndefined();
  });

  it("rejects mismatched result lengths", () => {
    expect(validatePromptSecretsValues([{}, {}], ["only-one"])).toBeUndefined();
    expect(validatePromptSecretsValues([{}], ["one", "two"])).toBeUndefined();
  });

  it("preserves exact secret values in field order", () => {
    expect(validatePromptSecretsValues([{}, {}], ["  padded-secret  ", "token-123"])).toEqual([
      "  padded-secret  ",
      "token-123",
    ]);
  });
});
