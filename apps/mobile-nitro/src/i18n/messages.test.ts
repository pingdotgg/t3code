import { msg, part, plural, select } from "gt-i18n";
import { afterEach, describe, expect, it } from "@effect/vitest";

import "../platform/intlPolyfills.ts";
import { applyLanguage, currentFormattingLocale, currentReadyMessages, m } from "./messages.ts";

describe("mobile-nitro i18n (GT v12)", () => {
  afterEach(async () => {
    await applyLanguage("en", []);
  });

  it("withholds persisted copy until the requested catalog is active", async () => {
    const chinese = applyLanguage("system", ["zh-CN"]);
    expect(currentReadyMessages()).toBeUndefined();
    await chinese;
    expect(currentReadyMessages()?.(msg("Cancel"))).toBe("取消");

    const english = applyLanguage("en", []);
    expect(currentReadyMessages()).toBeUndefined();
    await english;
    expect(currentReadyMessages()?.(msg("Cancel"))).toBe("Cancel");

    const unchanged = applyLanguage("en", []);
    await unchanged;
    expect(currentReadyMessages()).toBeDefined();
  });

  it("renders plain strings, variables, plurals, and selects in English by default", () => {
    expect(m(msg("Cancel"))).toBe("Cancel");
    expect(m(msg`Stop ${{ position: 2 }}`)).toBe("Stop 2");
    expect(
      m(
        msg`${plural({ count: 1 }, { one: part`${{ count: 1 }} item`, other: part`${{ count: 1 }} items` })}`,
      ),
    ).toBe("1 item");
    expect(
      m(
        msg`${plural({ count: 3 }, { one: part`${{ count: 3 }} item`, other: part`${{ count: 3 }} items` })}`,
      ),
    ).toBe("3 items");
    expect(
      m(
        msg`Open ${select({ term: "mr" as "mr" | "cr" | "pr" }, { mr: "merge request", cr: "change request", other: "pull request" })}`,
      ),
    ).toBe("Open merge request");
  });

  it("switches to a non-English catalog and resolves both plain and templated messages", async () => {
    await applyLanguage("system", ["de-AT"]);
    expect(currentFormattingLocale()).toBe("de-AT");
    expect(m(msg("Cancel"))).toBe("Abbrechen");
    await applyLanguage("system", ["de-CH"]);
    expect(currentFormattingLocale()).toBe("de-CH");
    expect(m(msg("Cancel"))).toBe("Abbrechen");
    expect(m(msg`#${{ number: 42 }} changes`)).not.toBe("#42 changes");
    await applyLanguage("en", []);
    expect(m(msg("Cancel"))).toBe("Cancel");
  });

  it("shows a settings page with no environment connected in Polish", async () => {
    await applyLanguage("pl", []);
    expect(m(msg("Connect an environment to change its settings."))).not.toBe(
      "Connect an environment to change its settings.",
    );
  });

  it.each(["de", "fr", "ja", "ko", "pl", "pt-BR", "ru", "sv", "zh"])(
    "shows an empty license search in %s",
    async (language) => {
      await applyLanguage(language, []);
      expect(m(msg("No licenses match that search."))).not.toBe("No licenses match that search.");
    },
  );

  it("keeps cached plural answers apart for rules that differ", () => {
    const ask = (rules: Intl.PluralRules) => [1, 2].map((count) => rules.select(count));
    expect(ask(new Intl.PluralRules("en"))).toEqual(["one", "other"]);
    expect(ask(new Intl.PluralRules("en", { type: "ordinal" }))).toEqual(["one", "two"]);
    expect(ask(new Intl.PluralRules("ru"))).toEqual(["one", "few"]);
    expect(new Intl.PluralRules("en", { minimumFractionDigits: 1 }).select(1)).toBe("other");
  });
});
