import { readAloudText } from "@t3tools/shared/read-aloud";
import { setLocale } from "gt-react";
import { Engine } from "speech-rule-engine/mjs/common/engine.js";
import { expect, it, vi } from "vite-plus/test";

const settings = vi.hoisted(() => ({ mathRenderingEnabled: true }));
vi.mock("../hooks/useSettings", () => ({ getClientSettings: () => settings }));

import { prepareReadAloudMath } from "./readAloudMath";

it("reads rendered formulas the way screen readers say them, and TeX when math shows as text", async () => {
  using _settings = {
    [Symbol.dispose]: () => {
      settings.mathRenderingEnabled = true;
    },
  };
  const markdown =
    "The loss is $x^2 + y^2$ over $n$ samples.\n\n$$\n\\frac{a}{b}\n$$\n\nPrices stay $5 and $10.";
  using request = vi.spyOn(XMLHttpRequest.prototype, "open");
  const speakMath = await prepareReadAloudMath(markdown);
  // The bundled rules must win over the engine's CDN download.
  expect(request).not.toHaveBeenCalled();
  expect(readAloudText(markdown, true, { math: speakMath })).toBe(
    "The loss is x squared plus y squared over n samples.\na over b.\nPrices stay $5 and $10.",
  );

  settings.mathRenderingEnabled = false;
  expect(await prepareReadAloudMath(markdown)).toBeUndefined();
  expect(readAloudText(markdown, true)).toContain("$x^2 + y^2$");
});

it("serializes overlapping locale switches on the shared engine singleton", async () => {
  await using _locale = { [Symbol.asyncDispose]: () => setLocale("en") };
  await setLocale("en");
  await prepareReadAloudMath("$x$");
  const engine = Engine.getInstance();
  const originalLoader = engine.customLoader;
  if (typeof originalLoader !== "function") throw new Error("Expected the bundled rule loader.");
  const originalSetCustomLoader = engine.setCustomLoader.bind(engine);
  const deGate = Promise.withResolvers<void>();
  let inFlight = 0;
  let maxInFlight = 0;
  const loaded: string[] = [];

  const wrapLoader = (loader: (name: string) => Promise<string>) => async (name: string) => {
    loaded.push(name);
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      if (name === "de") await deGate.promise;
      return await loader(name);
    } finally {
      inFlight--;
    }
  };

  engine.customLoader = wrapLoader(originalLoader);
  using _setLoader = vi.spyOn(engine, "setCustomLoader").mockImplementation((loader) => {
    originalSetCustomLoader(loader ? wrapLoader(loader) : loader);
  });

  try {
    await setLocale("de");
    const dePromise = prepareReadAloudMath("$x^2$")!;
    await vi.waitFor(() => expect(loaded).toContain("de"));

    await setLocale("fr");
    const frPromise = prepareReadAloudMath("$x^2$")!;
    // Flush microtasks so unserialized setup enters "fr" while "de" is still blocked.
    for (let i = 0; i < 20; i++) await Promise.resolve();
    const concurrentLoads = maxInFlight;

    deGate.resolve();
    const [speakDe, speakFr] = await Promise.all([dePromise, frPromise]);
    expect(concurrentLoads).toBe(1);
    expect(readAloudText("$x^2$", true, { math: speakDe })).toBe("x Quadrat.");
    expect(readAloudText("$x^2$", true, { math: speakFr })).toBe("x au carré.");
    expect(loaded).toEqual(["de", "fr"]);
  } finally {
    deGate.resolve();
    engine.customLoader = originalLoader;
  }
});
