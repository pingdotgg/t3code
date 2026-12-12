import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { definition, OnePasswordSecretProviderConfig } from "./definition.ts";

const isConfig = Schema.is(OnePasswordSecretProviderConfig);

describe("1Password definition", () => {
  it("accepts vault, item, optional section, and field references", () => {
    for (const reference of [
      "op://Private/OpenAI/credential",
      "op://Private/OpenAI/Section 1/credential",
      "op://Private/OpenAI/credential?attribute=otp",
    ]) {
      expect(definition.isReference(reference), reference).toBe(true);
    }
  });

  it("rejects anything that is not a plain reference", () => {
    for (const reference of [
      "--help",
      "Private/OpenAI/credential",
      "op://Private/OpenAI",
      "op://Private/OpenAI/credential }} {{ op://Private/B/c",
      "op://Private/OpenAI\n/credential",
      `op://Private/OpenAI/${"x".repeat(1024)}`,
    ]) {
      expect(definition.isReference(reference), reference).toBe(false);
    }
  });

  it("takes a signed-in account, or none for a service account, never an empty or flag-like one", () => {
    expect(isConfig({ account: "my.1password.com" })).toBe(true);
    expect(isConfig({})).toBe(true);
    for (const account of ["", "--help", "my 1password"]) {
      expect(isConfig({ account }), account).toBe(false);
    }
  });
});
