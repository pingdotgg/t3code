import {
  DEFAULT_MODEL_BY_PROVIDER,
  DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER,
  ProviderDriverKind,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { resolveDefaultWarmUpModel } from "./warmUp.ts";

const CODEX_DRIVER = ProviderDriverKind.make("codex");

describe("resolveDefaultWarmUpModel", () => {
  it("returns the configured small text-generation model when present in live models", () => {
    const smallModel = DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER[CODEX_DRIVER];
    expect(smallModel).toBeDefined();
    expect(
      resolveDefaultWarmUpModel({
        driver: CODEX_DRIVER,
        models: [
          { slug: "gpt-6.3-astra", isDefault: true },
          { slug: smallModel!, isDefault: false },
        ],
      }),
    ).toBe(smallModel);
  });

  it("falls back to the catalog isDefault model when the small model is absent", () => {
    expect(
      resolveDefaultWarmUpModel({
        driver: CODEX_DRIVER,
        models: [{ slug: "gpt-6-astra" }, { slug: "gpt-6.3-astra", isDefault: true }],
      }),
    ).toBe("gpt-6.3-astra");
  });

  it("falls back to the first model when neither small model nor isDefault is present", () => {
    expect(
      resolveDefaultWarmUpModel({
        driver: CODEX_DRIVER,
        models: [{ slug: "first-model" }, { slug: "second-model" }],
      }),
    ).toBe("first-model");
  });

  it("falls back to explicit defaultModel and then DEFAULT_MODEL_BY_PROVIDER when models are empty", () => {
    expect(
      resolveDefaultWarmUpModel({
        driver: CODEX_DRIVER,
        models: [],
        defaultModel: "custom-fallback",
      }),
    ).toBe("custom-fallback");

    expect(
      resolveDefaultWarmUpModel({
        driver: CODEX_DRIVER,
        models: [],
      }),
    ).toBe(DEFAULT_MODEL_BY_PROVIDER[CODEX_DRIVER]);
  });

  it("returns undefined for an unknown driver with no models and no fallback", () => {
    expect(
      resolveDefaultWarmUpModel({
        driver: ProviderDriverKind.make("unknown-driver"),
        models: [],
      }),
    ).toBeUndefined();
  });
});
