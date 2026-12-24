import { msg, part, plural, select } from "gt-i18n";
import { afterEach, describe, expect, it } from "@effect/vitest";

import "../platform/intlPolyfills.ts";
import { applyLanguage, currentFormattingLocale, m } from "./messages.ts";

describe("mobile-nitro i18n (GT v12)", () => {
  afterEach(async () => {
    await applyLanguage("en", []);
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

  it("calls an agent 智能体, not a proxy, in Simplified Chinese", async () => {
    await applyLanguage("zh", []);
    expect(m(msg("Subagents"))).toBe("子智能体");
    expect(m(msg("Runs before each scheduled run. The agent starts only if it exits 0."))).toBe(
      "在每次计划运行前执行。仅当它以 0 退出时才启动智能体。",
    );
  });

  it("keeps cached plural answers apart for rules that differ", () => {
    const ask = (rules: Intl.PluralRules) => [1, 2].map((count) => rules.select(count));
    expect(ask(new Intl.PluralRules("en"))).toEqual(["one", "other"]);
    expect(ask(new Intl.PluralRules("en", { type: "ordinal" }))).toEqual(["one", "two"]);
    expect(ask(new Intl.PluralRules("ru"))).toEqual(["one", "few"]);
    expect(new Intl.PluralRules("en", { minimumFractionDigits: 1 }).select(1)).toBe("other");
  });
});
