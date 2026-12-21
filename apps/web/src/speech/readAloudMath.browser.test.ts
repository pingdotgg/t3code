import { readAloudText } from "@t3tools/shared/read-aloud";
import { setLocale } from "gt-react";
import { Engine } from "speech-rule-engine/mjs/common/engine.js";
import { expect, it, vi } from "vite-plus/test";

const settings = vi.hoisted(() => ({ mathRenderingEnabled: true }));
vi.mock("../hooks/useSettings", () => ({ getClientSettings: () => settings }));

import { prepareReadAloudMath, resolveMathLocale } from "./readAloudMath";

const restoreLocale = () => ({
  [Symbol.asyncDispose]: () => setLocale("en"),
});

async function warmEngine() {
  await setLocale("en");
  await prepareReadAloudMath("$x$");
  const engine = Engine.getInstance();
  const originalLoader = engine.customLoader;
  if (typeof originalLoader !== "function")
    throw new Error("Expected bundled speech rule custom loader to be installed.");
  return { engine, originalLoader };
}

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
  await using _locale = restoreLocale();
  const { engine, originalLoader } = await warmEngine();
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

it("keeps a newer working engine after an older setup fails and rejects prototype rule keys", async () => {
  await using _locale = restoreLocale();
  const { engine, originalLoader } = await warmEngine();

  const originalSetCustomLoader = engine.setCustomLoader.bind(engine);
  const esGate = Promise.withResolvers<void>();
  let esLoaded = false;
  let esReadyFailed = false;
  const wrapLoader = (loader: (name: string) => Promise<string>) => async (name: string) => {
    if (name === "es") {
      esLoaded = true;
      await esGate.promise;
    }
    return loader(name);
  };
  engine.customLoader = wrapLoader(originalLoader);
  using _setLoader = vi.spyOn(engine, "setCustomLoader").mockImplementation((loader) => {
    originalSetCustomLoader(loader ? wrapLoader(loader) : loader);
  });

  const originalConfigurate = engine.configurate.bind(engine);
  const configured: string[] = [];
  using _configurate = vi.spyOn(engine, "configurate").mockImplementation((feature) => {
    if (typeof feature.locale === "string") configured.push(feature.locale);
    // Reject the "es" call during engineReady() (feature = {}) after "es" rule loading finishes.
    if (feature.locale === undefined && esLoaded && !esReadyFailed) {
      esReadyFailed = true;
      throw new Error("es failed");
    }
    return originalConfigurate(feature);
  });

  try {
    await setLocale("es");
    const esResult = prepareReadAloudMath("$x^2$")!.then(
      () => null,
      (error: unknown) => error,
    );
    await vi.waitFor(() => expect(esLoaded).toBe(true));

    await setLocale("ko");
    const koPromise = prepareReadAloudMath("$x^2$")!;
    // Release "es" now so on unfixed code it fails after "ko" replaced the singleton promise.
    esGate.resolve();

    expect(await esResult).toMatchObject({ message: "es failed" });
    const speakKo = await koPromise;
    const koSpeech = readAloudText("$x^2$", true, { math: speakKo });
    expect(koSpeech).toBeTruthy();

    const setupsBeforeReuse = configured.length;
    const speakKoAgain = await prepareReadAloudMath("$x^2$")!;
    expect(readAloudText("$x^2$", true, { math: speakKoAgain })).toBe(koSpeech);
    expect(configured.length).toBe(setupsBeforeReuse);

    await expect(originalLoader("toString")).rejects.toThrow("No math speech rules for toString.");
    await expect(originalLoader("constructor")).rejects.toThrow(
      "No math speech rules for constructor.",
    );
    expect(typeof (await originalLoader("base"))).toBe("string");
    expect(resolveMathLocale("DE-DE")).toBe("de");
    expect(resolveMathLocale("Fr")).toBe("fr");
    expect(resolveMathLocale("base")).toBe("en");
    expect(resolveMathLocale("toString")).toBe("en");
    expect(resolveMathLocale("constructor")).toBe("en");
    expect(resolveMathLocale("__proto__")).toBe("en");
    expect(resolveMathLocale("pt-BR")).toBe("en");
    expect(resolveMathLocale("")).toBe("en");
  } finally {
    esGate.resolve();
    engine.customLoader = originalLoader;
  }
});
