import { expect, it } from "vite-plus/test";

import { nativeSpeechLanguage } from "./nativeLanguage.ts";

const nemotron = ["en-US", "en-GB", "es-US", "es-ES", "de-DE"];

it.each([
  ["auto omits the hint", nemotron, "auto", undefined],
  ["bare code takes the first regional entry", nemotron, "en", "en-US"],
  ["unadvertised language passes through", nemotron, "fr", "fr"],
])("%s", (_name, advertised, language, expected) => {
  expect(nativeSpeechLanguage(advertised, language)).toBe(expected);
});
