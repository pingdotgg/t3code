import { describe, expect, it } from "vite-plus/test";
import {
  buildEdgeCatalog,
  createEdgeWordMatcher,
  escapeEdgeSsmlText,
  formatEdgeRate,
  generateEdgeSecMsGec,
  selectEdgeVoice,
} from "./EdgeSpeechSynthesis.ts";

describe("EdgeSpeechSynthesis helpers", () => {
  it("generates a v2 Sec-MS-GEC token in CS64-SHA256 hex format stable within 5-minute windows", () => {
    const tokenA = generateEdgeSecMsGec(1_765_470_005);
    const tokenB = generateEdgeSecMsGec(1_765_470_250);
    const tokenNextWindow = generateEdgeSecMsGec(1_765_470_305);

    expect(tokenA).toMatch(/^[0-9A-F]{16}-[0-9A-F]{64}$/);
    expect(tokenA).toBe(tokenB);
    expect(tokenA).not.toBe(tokenNextWindow);
  });

  it("formats speed values as Edge SSML prosody rate percentages", () => {
    expect(formatEdgeRate(1)).toBe("+0%");
    expect(formatEdgeRate(1.25)).toBe("+25%");
    expect(formatEdgeRate(0.75)).toBe("-25%");
    expect(formatEdgeRate(1.5)).toBe("+50%");
  });

  it("escapes XML entities and strips forbidden XML 1.0 control characters", () => {
    expect(escapeEdgeSsmlText(`A & B <tag> "ok" 'yes'\u0000\u0007\nline`)).toBe(
      "A &amp; B &lt;tag&gt; &quot;ok&quot; &apos;yes&apos;  \nline",
    );
  });

  it("auto-selects Uzbek, Russian, or multilingual English voices when voice is empty", () => {
    expect(selectEdgeVoice("Salom! Bu javobni o'qib beradi.", "", "auto")).toBe(
      "uz-UZ-MadinaNeural",
    );
    expect(selectEdgeVoice("Салом, бу ўзбекча матн.", "", "auto")).toBe("uz-UZ-MadinaNeural");
    expect(selectEdgeVoice("Привет, это ответ агента.", "", "auto")).toBe("ru-RU-SvetlanaNeural");
    expect(selectEdgeVoice("Hello, your response is ready.", "", "auto")).toBe(
      "en-US-EmmaMultilingualNeural",
    );
    expect(selectEdgeVoice("Hello", "uz-UZ-SardorNeural", "auto")).toBe("uz-UZ-SardorNeural");
    expect(selectEdgeVoice("Hello", "", "uz")).toBe("uz-UZ-MadinaNeural");
  });

  it("matches sequential Edge WordBoundary events back to UTF-16 offsets and seconds", () => {
    const match = createEdgeWordMatcher("Salom! Bu o'qish testi.");
    expect(match("Salom", 1_375_000, 4_000_000)).toEqual({
      start: 0,
      end: 5,
      startSeconds: 0.138,
      endSeconds: 0.538,
    });
    expect(match("Bu", 15_625_000, 875_000)).toEqual({
      start: 7,
      end: 9,
      startSeconds: 1.563,
      endSeconds: 1.65,
    });
    expect(match("o'qish", 28_875_000, 3_000_000)).toEqual({
      start: 10,
      end: 16,
      startSeconds: 2.888,
      endSeconds: 3.188,
    });
  });

  it("orders preferred voices first and sets provider word timings in the Edge catalog", () => {
    const catalog = buildEdgeCatalog([
      {
        ShortName: "de-DE-KatjaNeural",
        FriendlyName: "Microsoft Katja Online (Natural) - German (Germany)",
        Gender: "Female",
        Locale: "de-DE",
      },
      {
        ShortName: "uz-UZ-MadinaNeural",
        FriendlyName: "Microsoft Madina Online (Natural) - Uzbek (Uzbekistan)",
        Gender: "Female",
        Locale: "uz-UZ",
      },
    ]);

    expect(catalog.apiKeyProvider).toBeNull();
    expect(catalog.speedAppliedByProvider).toBe(true);
    expect(catalog.wordTimings).toBe("provider");
    expect(catalog.models[0]?.voices).toEqual(["uz-UZ-MadinaNeural", "de-DE-KatjaNeural"]);
    expect(catalog.models[0]?.voiceNames?.["uz-UZ-MadinaNeural"]).toBe(
      "Madina - Uzbek (Uzbekistan) (Female)",
    );
  });
});
