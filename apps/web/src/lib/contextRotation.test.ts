import {
  DEFAULT_EFFICIENT_CONTEXT_LIMIT_TOKENS,
  MAX_EFFICIENT_CONTEXT_LIMIT_TOKENS,
  MIN_EFFICIENT_CONTEXT_LIMIT_TOKENS,
} from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";
import {
  CONTEXT_ROTATION_SUMMARY_PROMPT,
  classifyContextRotation,
  parseEfficientContextLimitInput,
  shouldShowContextRotationBanner,
} from "./contextRotation";

describe("classifyContextRotation", () => {
  it("returns none when disabled (null limit) or tokens are missing/below 90%", () => {
    expect(classifyContextRotation(250_000, null)).toBe("none");
    expect(classifyContextRotation(null, DEFAULT_EFFICIENT_CONTEXT_LIMIT_TOKENS)).toBe("none");
    expect(classifyContextRotation(undefined, DEFAULT_EFFICIENT_CONTEXT_LIMIT_TOKENS)).toBe("none");
    expect(classifyContextRotation(Number.NaN, DEFAULT_EFFICIENT_CONTEXT_LIMIT_TOKENS)).toBe(
      "none",
    );
    expect(classifyContextRotation(161_999, 180_000)).toBe("none");
  });

  it("returns warning at >= 90% of the configured limit and error at >= 100%", () => {
    expect(classifyContextRotation(162_000, 180_000)).toBe("warning");
    expect(classifyContextRotation(179_999, 180_000)).toBe("warning");
    expect(classifyContextRotation(180_000, 180_000)).toBe("error");
    expect(classifyContextRotation(250_000, 180_000)).toBe("error");
  });

  it("adapts dynamically when the user changes the limit", () => {
    expect(classifyContextRotation(180_000, 200_000)).toBe("warning");
    expect(classifyContextRotation(199_999, 200_000)).toBe("warning");
    expect(classifyContextRotation(200_000, 200_000)).toBe("error");
    expect(classifyContextRotation(108_000, 120_000)).toBe("warning");
    expect(classifyContextRotation(120_000, 120_000)).toBe("error");
  });
});

describe("parseEfficientContextLimitInput", () => {
  it("parses empty/off/0 as null (disabled)", () => {
    expect(parseEfficientContextLimitInput("")).toEqual({ ok: true, value: null });
    expect(parseEfficientContextLimitInput("  ")).toEqual({ ok: true, value: null });
    expect(parseEfficientContextLimitInput("off")).toEqual({ ok: true, value: null });
    expect(parseEfficientContextLimitInput("None")).toEqual({ ok: true, value: null });
    expect(parseEfficientContextLimitInput("0")).toEqual({ ok: true, value: null });
  });

  it("parses k/m shorthand and raw integers within bounds", () => {
    expect(parseEfficientContextLimitInput("180k")).toEqual({ ok: true, value: 180_000 });
    expect(parseEfficientContextLimitInput("200K")).toEqual({ ok: true, value: 200_000 });
    expect(parseEfficientContextLimitInput("180,000")).toEqual({ ok: true, value: 180_000 });
    expect(parseEfficientContextLimitInput("180_000")).toEqual({ ok: true, value: 180_000 });
    expect(parseEfficientContextLimitInput("0.2m")).toEqual({ ok: true, value: 200_000 });
    expect(parseEfficientContextLimitInput("1m")).toEqual({
      ok: true,
      value: MAX_EFFICIENT_CONTEXT_LIMIT_TOKENS,
    });
    expect(parseEfficientContextLimitInput("20k")).toEqual({
      ok: true,
      value: MIN_EFFICIENT_CONTEXT_LIMIT_TOKENS,
    });
  });

  it("rejects out-of-range or malformed values", () => {
    expect(parseEfficientContextLimitInput("19k")).toEqual({ ok: false });
    expect(parseEfficientContextLimitInput("200000.5")).toEqual({ ok: false });
    expect(parseEfficientContextLimitInput("1.5m")).toEqual({ ok: false });
    expect(parseEfficientContextLimitInput("-180k")).toEqual({ ok: false });
    expect(parseEfficientContextLimitInput("abc")).toEqual({ ok: false });
  });
});

describe("shouldShowContextRotationBanner", () => {
  it("hides when level is none", () => {
    expect(shouldShowContextRotationBanner({ level: "none", dismissedLevel: null })).toBe(false);
  });

  it("shows when not dismissed and hides when dismissed at the same level", () => {
    expect(shouldShowContextRotationBanner({ level: "warning", dismissedLevel: null })).toBe(true);
    expect(shouldShowContextRotationBanner({ level: "warning", dismissedLevel: "warning" })).toBe(
      false,
    );
    expect(shouldShowContextRotationBanner({ level: "error", dismissedLevel: "error" })).toBe(
      false,
    );
  });

  it("re-shows when dismissed at warning and later crossing the critical limit", () => {
    expect(shouldShowContextRotationBanner({ level: "error", dismissedLevel: "warning" })).toBe(
      true,
    );
  });

  it("exposes a non-empty fallback summary prompt", () => {
    expect(CONTEXT_ROTATION_SUMMARY_PROMPT.trim().length).toBeGreaterThan(0);
  });
});
