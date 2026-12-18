import { expect, it } from "vite-plus/test";

import { nativeSpeechLanguage } from "./nativeLanguage.ts";

const nemotron = ["en-US", "en-GB", "es-US", "es-ES", "de-DE"];

it.each([
  ["auto omits the hint", nemotron, "auto", undefined],
  ["bare code takes the first regional entry", nemotron, "en", "en-US"],
  ["regional hint uses a bare model code", ["en", "pt"], "pt_BR", "pt"],
  ["exact region beats a bare code", ["pt", "pt-BR"], "pt_BR", "pt-BR"],
  ["does not switch regions", ["pt-PT"], "pt-BR", "pt-BR"],
  ["unadvertised language passes through", nemotron, "fr", "fr"],
])("%s", (_name, advertised, language, expected) => {
  expect(nativeSpeechLanguage(advertised, language)).toBe(expected);
});
