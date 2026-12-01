import { describe, expect, it } from "vite-plus/test";

import { parseCustomLanguage } from "./customLanguages.ts";

const source = {
  "0000000000000001": "Settings",
  "0000000000000002": ["Open ", { t: "code", i: 1, c: "file" }],
  "0000000000000003": "Projects",
};

describe("parseCustomLanguage", () => {
  it("uses the current platform catalog and leaves missing messages to English", () => {
    const pack = JSON.stringify({
      locale: "nl-nl",
      name: "Nederlands",
      messages: {
        "0000000000000001": "Instellingen",
        "0000000000000002": [{ t: "code", i: 1, c: "bestand" }, " openen"],
        "0000000000000003": "",
        "0000000000000004": "Obsolete",
      },
      mobileMessages: { "0000000000000001": "Mobiele instellingen" },
      desktopMessages: { "0000000000000001": "Instellingen" },
    });

    expect(parseCustomLanguage(pack, source, ["en"], "web")).toMatchObject({
      locale: "nl-NL",
      messages: {
        "0000000000000001": "Instellingen",
        "0000000000000002": [{ t: "code", i: 1, c: "bestand" }, " openen"],
      },
      total: 3,
      desktopMessages: { "0000000000000001": "Instellingen" },
    });
    expect(parseCustomLanguage(pack, source, ["en"], "mobile")?.messages).toEqual({
      "0000000000000001": "Mobiele instellingen",
    });
  });

  it("rejects built-in locales and does not accept replacement markup", () => {
    const messages = { "0000000000000002": [{ t: "a", i: 1, c: "bestand" }] };
    expect(
      parseCustomLanguage(
        JSON.stringify({ locale: "nl", name: "Nederlands", messages }),
        source,
        ["en"],
        "web",
      ),
    ).toBeUndefined();
    expect(
      parseCustomLanguage(
        JSON.stringify({
          locale: "fr",
          name: "French",
          messages: { "0000000000000001": "Réglages" },
        }),
        source,
        ["en", "fr"],
        "web",
      ),
    ).toBeUndefined();
  });
});
