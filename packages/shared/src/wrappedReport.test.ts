import { describe, expect, it } from "vite-plus/test";

import { wrappedFamilyOf, wrappedProviderFamilyOf } from "./wrappedReport.ts";

describe("Wrapped prompt attribution", () => {
  it("counts third-party models under the provider that ran them", () => {
    expect(wrappedProviderFamilyOf("opencode")).toBe("opencode");
    expect(wrappedProviderFamilyOf("antigravity")).toBe("gemini");
    expect(wrappedProviderFamilyOf(null)).toBe("other");
    expect(wrappedProviderFamilyOf("constructor")).toBe("other");
  });

  it("still identifies the model family for model rankings", () => {
    expect(wrappedFamilyOf("opencode", "opencode/muse-spark-1.3-contributor-free")).toBe("muse");
    expect(wrappedFamilyOf("opencode", "claude-opus-5")).toBe("claude");
  });
});
