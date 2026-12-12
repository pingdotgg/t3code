import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { describe, expect, vi } from "vite-plus/test";
import {
  EdgeSpeechSynthesis,
  layer,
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

    // Cross-checked with edge-tts's independent v2 generator at this timestamp.
    expect(tokenA).toBe(
      "8C328FD749D76417-49333BD28771C9AFBD141E01AA9166B8372F99B72D8E45D28A6E74AB41A821A5",
    );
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
    expect(escapeEdgeSsmlText("a\uFFFE\uFFFF\uD800😀")).toBe("a   😀");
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
    expect(selectEdgeVoice("The dog's ball rolled away.", "", "auto")).toBe(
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

describe("Edge speech stream", () => {
  it.effect("validates selected voices using catalog availability", () =>
    Effect.gen(function* () {
      let sentSsml = "";
      class FakeSocket extends EventTarget {
        static OPEN = 1;
        static CONNECTING = 0;
        readyState = 1;
        constructor() {
          super();
          queueMicrotask(() => this.dispatchEvent(new Event("open")));
        }
        send(message: string) {
          if (!message.includes("Path:ssml")) return;
          sentSsml = message;
          const header = new TextEncoder().encode("Path:audio");
          this.dispatchEvent(
            new MessageEvent("message", {
              data: new Uint8Array([0, header.length, ...header, 42]),
            }),
          );
          this.dispatchEvent(new MessageEvent("message", { data: "Path:turn.end" }));
        }
        close() {
          this.readyState = 3;
        }
      }
      vi.stubGlobal("WebSocket", FakeSocket);
      try {
        const makeService = (response: () => Response) =>
          EdgeSpeechSynthesis.pipe(
            Effect.provide(
              layer.pipe(
                Layer.provide(NodeServices.layer),
                Layer.provide(NodeCrypto.layerSecureRandom),
                Layer.provide(
                  Layer.succeed(
                    HttpClient.HttpClient,
                    HttpClient.make((request) =>
                      Effect.sync(() => HttpClientResponse.fromWeb(request, response())),
                    ),
                  ),
                ),
              ),
            ),
          );
        const fallback = yield* makeService(() => new Response("unavailable", { status: 503 }));
        const request = {
          text: "Hello",
          model: "",
          voice: "en-US-JennyNeural",
          speed: 1,
          language: "en",
        };
        yield* fallback.stream(request).pipe(Stream.runCollect);
        expect(sentSsml).toContain("en-US-JennyNeural");
        sentSsml = "";
        yield* fallback
          .stream({ ...request, voice: "x' onload='attack" })
          .pipe(Stream.runCollect, Effect.flip);
        expect(sentSsml).toBe("");

        const authoritative = yield* makeService(() =>
          Response.json([{ ShortName: "en-US-AriaNeural", Locale: "en-US" }]),
        );
        yield* authoritative.stream(request).pipe(Stream.runCollect, Effect.flip);
        expect(sentSsml).toBe("");
      } finally {
        vi.unstubAllGlobals();
      }
    }),
  );

  it.effect("keeps the last audio frame before turn.end and fails an early close", () =>
    Effect.gen(function* () {
      let endNormally = true;
      class FakeSocket extends EventTarget {
        static OPEN = 1;
        static CONNECTING = 0;
        readyState = 1;
        messages: string[] = [];
        constructor() {
          super();
          queueMicrotask(() => this.dispatchEvent(new Event("open")));
        }
        send(message: string) {
          this.messages.push(message);
          if (this.messages.length === 2) {
            expect(this.messages[0]).toContain("Path:speech.config");
            expect(this.messages[1]).toContain("Path:ssml");
            const header = new TextEncoder().encode("Path:audio");
            const bytes = new Uint8Array([0, header.length, ...header, 42]);
            this.dispatchEvent(new MessageEvent("message", { data: new Blob([bytes]) }));
            if (endNormally)
              this.dispatchEvent(new MessageEvent("message", { data: "Path:turn.end" }));
            else this.dispatchEvent(new Event("close"));
          }
        }
        close() {
          this.readyState = 3;
        }
      }
      vi.stubGlobal("WebSocket", FakeSocket);
      try {
        const service = yield* EdgeSpeechSynthesis.pipe(
          Effect.provide(
            layer.pipe(
              Layer.provide(NodeServices.layer),
              Layer.provide(NodeCrypto.layerSecureRandom),
              Layer.provide(FetchHttpClient.layer),
            ),
          ),
        );
        const request = { text: "Hello", model: "", voice: "", speed: 1, language: "en" };
        const result = yield* service.stream(request).pipe(Stream.runCollect);
        expect(
          Array.from(result, (part) => (part instanceof Uint8Array ? [...part] : part)),
        ).toEqual([[42]]);
        endNormally = false;
        yield* service.stream(request).pipe(Stream.runCollect, Effect.flip);
      } finally {
        vi.unstubAllGlobals();
      }
    }),
  );
});
