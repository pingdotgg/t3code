import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { definition, normalizeBwsSecretReference } from "./definition.ts";

describe("Bitwarden secret references", () => {
  it("accepts key names and preserves their case", () => {
    expect(normalizeBwsSecretReference("  Stripe_API.v2-prod ")).toBe("bws://Stripe_API.v2-prod");
    expect(normalizeBwsSecretReference("bws://_API")).toBe("bws://_API");
    expect(definition.isReference("Stripe_API")).toBe(false);
    expect(definition.isReference(`bws://${"A".repeat(128)}`)).toBe(true);
  });

  it("rejects paths, URI components, and invalid key names", () => {
    for (const input of [
      "",
      "-flag",
      "bws://host/path",
      "bws://a?b",
      "a b",
      "a\nb",
      "A".repeat(129),
    ]) {
      expect(normalizeBwsSecretReference(input)).toBeUndefined();
    }
  });

  it("accepts optional CLI configuration and rejects a token field", () => {
    const isConfig = Schema.is(definition.configSchema);
    expect(isConfig({})).toBe(true);
    expect(
      isConfig({
        projectId: "00000000-0000-4000-8000-000000000001",
        binaryPath: "/usr/local/bin/bws",
      }),
    ).toBe(true);
    expect(isConfig({ projectId: "--help" })).toBe(false);
    expect(isConfig({ BWS_ACCESS_TOKEN: "test-only" })).toBe(false);
  });
});
