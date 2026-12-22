import * as NodeModule from "node:module";

import { assert, it, vi } from "@effect/vitest";
import { readAloudText } from "@t3tools/shared/read-aloud";

import { prepareReadAloudMath } from "./math.ts";

it("reads rendered formulas the way screen readers say them, and TeX when math shows as text, as apps/web", async () => {
  // Node has no DOM: the engine falls back to the XML DOM it requires, as on the server.
  const require = NodeModule.createRequire(import.meta.resolve("speech-rule-engine"));
  vi.stubGlobal("require", require);
  // The bundled rules must win over the engine's own download, as apps/web.
  const download = vi.fn();
  vi.stubGlobal("fetch", download);
  const markdown =
    "The loss is $x^2 + y^2$ over $n$ samples.\n\n$$\n\\frac{a}{b}\n$$\n\nPrices stay $5 and $10.";
  const speakMath = await prepareReadAloudMath(markdown, {
    mathRenderingEnabled: true,
    locale: "en",
  });
  assert.strictEqual(download.mock.calls.length, 0);
  assert.strictEqual(
    readAloudText(markdown, true, { math: speakMath }),
    "The loss is x squared plus y squared over n samples.\na over b.\nPrices stay $5 and $10.",
  );

  assert.isUndefined(prepareReadAloudMath(markdown, { mathRenderingEnabled: false, locale: "en" }));
  assert.include(readAloudText(markdown, true), "$x^2 + y^2$");
});

it("serializes overlapping locale switches on the shared engine, as apps/web (#62125)", async () => {
  vi.stubGlobal("require", NodeModule.createRequire(import.meta.resolve("speech-rule-engine")));
  await prepareReadAloudMath("$x$", { mathRenderingEnabled: true, locale: "en" });
  const { Engine } = await import("speech-rule-engine/mjs/common/engine.js");
  const engine = Engine.getInstance();
  const originalLoader = engine.customLoader;
  if (typeof originalLoader !== "function") throw new Error("Expected the bundled rule loader.");
  const deGate = Promise.withResolvers<void>();
  let inFlight = 0;
  let maxInFlight = 0;
  const loaded: Array<string> = [];
  engine.customLoader = async (name: string) => {
    loaded.push(name);
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      if (name === "de") await deGate.promise;
      return await originalLoader(name);
    } finally {
      inFlight--;
    }
  };
  try {
    const de = prepareReadAloudMath("$x^2$", { mathRenderingEnabled: true, locale: "de-DE" })!;
    await vi.waitFor(() => assert.include(loaded, "de"));
    const fr = prepareReadAloudMath("$x^2$", { mathRenderingEnabled: true, locale: "fr" })!;
    // Let an unserialized setup start loading "fr" while "de" is still blocked.
    for (let i = 0; i < 20; i++) await Promise.resolve();
    const concurrentLoads = maxInFlight;
    deGate.resolve();
    const [speakDe, speakFr] = await Promise.all([de, fr]);
    assert.strictEqual(concurrentLoads, 1);
    assert.strictEqual(readAloudText("$x^2$", true, { math: speakDe }), "x Quadrat.");
    assert.strictEqual(readAloudText("$x^2$", true, { math: speakFr }), "x au carré.");
    assert.deepStrictEqual(loaded, ["de", "fr"]);
  } finally {
    deGate.resolve();
    engine.customLoader = originalLoader;
  }
});
