import { describe, expect, it } from "vite-plus/test";

import { normalizeSpeechLanguage } from "./speechLanguage";

describe("normalizeSpeechLanguage", () => {
  it.each([
    ["auto", "auto"],
    ["en-US", "en-US"],
    ["en_US", "en-US"],
    ["pt-br", "pt-BR"],
    ["cmn-Hans-CN", "zh-Hans-CN"],
    ["zh-Hant-TW", "zh-Hant-TW"],
    ["en-US-u-mu-celsius", "en-US"],
    ["de-DE-x-private", "de-DE"],
  ])("canonicalizes %s to %s", (value, expected) => {
    expect(normalizeSpeechLanguage(value)).toBe(expected);
  });

  it.each([undefined, null, 3, "", "not a tag", "en--US", "x-private"])("rejects %s", (value) => {
    expect(normalizeSpeechLanguage(value)).toBeNull();
  });
});
