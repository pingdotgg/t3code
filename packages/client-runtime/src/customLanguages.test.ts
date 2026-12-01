import { describe, expect, it } from "vite-plus/test";

import { makeLanguageUpdate, parseCustomLanguage, summarizeLanguage } from "./customLanguages.ts";

const source = {
  "0000000000000001": "Settings",
  "0000000000000002": ["Open ", { t: "code", i: 1, c: "file" }],
  "0000000000000003": "Projects",
};
const sources = {
  messages: source,
  mobileMessages: source,
  desktopMessages: { "0000000000000001": "Settings" },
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

    expect(parseCustomLanguage(pack, sources, ["en"], "web")).toMatchObject({
      locale: "nl-NL",
      messages: {
        "0000000000000001": "Instellingen",
        "0000000000000002": [{ t: "code", i: 1, c: "bestand" }, " openen"],
      },
      total: 3,
      desktopMessages: { "0000000000000001": "Instellingen" },
    });
    expect(parseCustomLanguage(pack, sources, ["en"], "mobile")?.messages).toEqual({
      "0000000000000001": "Mobiele instellingen",
    });
  });

  it("rejects built-in locales and does not accept replacement markup", () => {
    const messages = { "0000000000000002": [{ t: "a", i: 1, c: "bestand" }] };
    expect(
      parseCustomLanguage(
        JSON.stringify({ locale: "nl", name: "Nederlands", messages }),
        sources,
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
        sources,
        ["en", "fr"],
        "web",
      ),
    ).toBeUndefined();
  });

  it("round-trips an update between clients with English placeholders, edits, and outdated entries", () => {
    const installed = parseCustomLanguage(
      JSON.stringify({
        locale: "nl",
        name: "Nederlands",
        messages: {
          "0000000000000001": "Instellingen",
          "0000000000000004": "An old translation",
        },
        mobileMessages: { "0000000000000001": "Mobiele instellingen" },
        desktopMessages: { "0000000000000001": "Settings" },
      }),
      sources,
      ["en"],
      "web",
    )!;
    const file = makeLanguageUpdate(installed, sources, "web");
    expect(file.messages["0000000000000003"]).toBe("Projects");
    expect(file.needsTranslation.messages).toEqual(["0000000000000002", "0000000000000003"]);
    expect(file.review.messages).toEqual({ "0000000000000004": "An old translation" });
    file.messages["0000000000000003"] = "Projecten";
    file.needsTranslation.mobileMessages = file.needsTranslation.mobileMessages.filter(
      (id) => id !== "0000000000000003",
    );
    const mobile = parseCustomLanguage(JSON.stringify(file), sources, ["en"], "mobile")!;
    const exportedAgain = makeLanguageUpdate(mobile, sources, "mobile");
    const web = parseCustomLanguage(JSON.stringify(exportedAgain), sources, ["en"], "web")!;
    expect(web.messages).toEqual({
      "0000000000000001": "Instellingen",
      "0000000000000003": "Projecten",
    });
    expect(web.companionMessages).toEqual({
      "0000000000000001": "Mobiele instellingen",
      "0000000000000003": "Projects",
    });
    expect(web.desktopMessages).toEqual(installed.desktopMessages);
    expect(web.review).toEqual(file.review);
    expect(summarizeLanguage(web, installed, sources, "web").messages).toEqual({
      added: 1,
      updated: 0,
      removed: 0,
      missing: 1,
      review: 1,
    });
  });
});
