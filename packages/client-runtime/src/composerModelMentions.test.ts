import { describe, expect, it, vi } from "vite-plus/test";

import {
  collectComposerModelMentions,
  composerModelMentionCandidates,
  composerModelMentionSources,
  composerModelMentionsToPlainText,
  formatComposerModelMention,
  modelMentionLinkPattern,
  rankComposerModelMentions,
} from "./composerModelMentions.ts";

const models = [
  { id: "traex:gpt", name: "GPT-6.1", driverKind: "codex", providerDisplayName: "Traex" },
  {
    id: "opencode:traex-gpt",
    name: "GPT-6.1",
    subProvider: "Traex",
    driverKind: "opencode",
    providerDisplayName: "OpenCode",
  },
  {
    id: "opencode:opus",
    name: "Claude Opus 5.5",
    subProvider: "Anthropic",
    driverKind: "opencode",
    providerDisplayName: "OpenCode",
  },
  {
    id: "claude:opus",
    name: "Claude Opus 5.5",
    driverKind: "claudeAgent",
    providerDisplayName: "Claude",
  },
];

function rank(query: string): string[] {
  return rankComposerModelMentions(models, query, (model) => model).map(
    ({ candidate }) => candidate.id,
  );
}

describe("rankComposerModelMentions", () => {
  it("offers no models for a bare @", () => {
    expect(rank("")).toEqual([]);
  });

  it("finds a model under every provider that serves it", () => {
    expect(rank("gpt").toSorted()).toEqual(["opencode:traex-gpt", "traex:gpt"]);
  });

  it("finds a model by its provider-qualified slug even when the display name omits it", () => {
    const candidate = {
      name: "Kimi K2.5",
      slug: "moonshotai/kimi-k2.5",
      driverKind: "pi",
      providerDisplayName: "Pi",
    };
    expect(rankComposerModelMentions([candidate], candidate.slug, (model) => model)).toMatchObject([
      { candidate },
    ]);
  });

  it("matches accents by meaning, not encoding, and keeps marks inside words", () => {
    const accented = [
      { id: "cafe", name: "Caf\u00e9 Pro", driverKind: "pi", providerDisplayName: "Pi" },
      // Cyrillic х + combining diaeresis has no precomposed form and is not folded, so the mark stays inside the word.
      { id: "cyrillic", name: "Х\u0308уз", driverKind: "pi", providerDisplayName: "Pi" },
    ];
    const rankAccented = (query: string) =>
      rankComposerModelMentions(accented, query, (model) => model).map(
        ({ candidate }) => candidate.id,
      );
    expect(rankAccented("cafe\u0301")).toEqual(["cafe"]);
    expect(rankAccented("уз")).toEqual([]);
  });

  it("splits words a mention joins with :, / or -", () => {
    expect(rank("opencode:traex")).toEqual(["opencode:traex-gpt"]);
    expect(rank("opencode/gpt")).toEqual(["opencode:traex-gpt"]);
    expect(rank("opencode-gpt")).toEqual(["opencode:traex-gpt"]);
  });

  it.each(["g", "pus"])("does not offer models whose words only contain @%s", (query) => {
    expect(rank(query)).toEqual([]);
  });
});

describe("collectComposerModelMentions", () => {
  it("reads back what formatComposerModelMention writes, inside prose", () => {
    const text = `use ${formatComposerModelMention("opencode", "anthropic/opus")}, then model:codex/gpt-5.4.`;
    expect(collectComposerModelMentions(text)).toEqual([
      {
        instanceId: "opencode",
        model: "anthropic/opus",
        source: "model:opencode/anthropic/opus",
        start: 4,
        end: 33,
      },
      { instanceId: "codex", model: "gpt-5.4", source: "model:codex/gpt-5.4", start: 40, end: 59 },
    ]);
  });

  it.each([
    ["(model:codex/gpt-6.1).", ["codex/gpt-6.1"]],
    ["(model:codex/GPT-6.1-Sol[1m]).", ["codex/GPT-6.1-Sol[1m]"]],
    ["[model:codex/gpt-5.4](https://example.com)", ["codex/gpt-5.4"]],
    ["(model:codex/gpt-5.4)(fast)", ["codex/gpt-5.4"]],
    ["(model:codex/gpt-5.4)[1]", ["codex/gpt-5.4"]],
    ["“model:codex/gpt-6.1”", ["codex/gpt-6.1"]],
    ["‘model:codex/gpt-6.1.’", ["codex/gpt-6.1"]],
    ["“model:codex/gpt-6.1”和“model:codex/gpt-5.4”", ["codex/gpt-6.1", "codex/gpt-5.4"]],
    // Outside curly quotes these may be a custom model's own characters, so the catalog decides.
    ["model:codex/team’s please", ["codex/team’s"]],
    ["“try model:codex/team” please", ["codex/team”"]],
  ])("bounds the reference in %s", (text, expected) => {
    const { mentions, rescans } = (() => {
      using split = vi.spyOn(String.prototype, "split");
      const mentions = collectComposerModelMentions(text);
      return { mentions, rescans: split.mock.calls.length };
    })();
    expect(mentions.map(({ instanceId, model }) => `${instanceId}/${model}`)).toEqual(expected);
    expect(rescans).toBeLessThanOrEqual(expected.length * 4);
  });
});

describe("composerModelMentionCandidates", () => {
  it.each([
    ["model:codex/team’s please", ["model:codex/team’s", "model:codex/team"]],
    ["“try model:codex/team.” please", ["model:codex/team.”", "model:codex/team"]],
    ["“model:codex/team’s”", ["model:codex/team’s", "model:codex/team"]],
    [
      "model:codex/team’s” please",
      ["model:codex/team’s”", "model:codex/team’s", "model:codex/team"],
    ],
    ["model:codex/team’-v2 please", ["model:codex/team’-v2"]],
  ])("offers the mention in %s as written first, then without its curly tail", (text, expected) => {
    const [mention] = collectComposerModelMentions(text);
    const candidates = composerModelMentionCandidates(mention!);
    expect(candidates.map((candidate) => candidate.source)).toEqual(expected);
    for (const candidate of candidates) {
      expect(text.slice(candidate.start, candidate.end)).toBe(candidate.source);
    }
    expect(composerModelMentionSources(text)).toEqual(expected.toSorted());
  });
});

describe("modelMentionLinkPattern", () => {
  const link = (text: string, sources: ReadonlyArray<string>) =>
    new RegExp(modelMentionLinkPattern(sources), "u").exec(text)?.[0];

  it.each([
    ["ask model:codex/team.", "model:codex/team"],
    ["“model:codex/team”", "model:codex/team"],
    ["“model:codex/team.”和", "model:codex/team"],
    ["‘model:codex/team’s", "model:codex/team"],
    ["“try model:codex/team.” please", "model:codex/team"],
    ["model:codex/team’s answer", "model:codex/team"],
    ["model:codex/team’-v2 answer", undefined],
    ["model:codex/team”和", undefined],
    ["“model:codex/team-v2”", undefined],
    ["(model:codex/team)和", "model:codex/team"],
    ["(model:codex/team.)和", "model:codex/team"],
    ["(model:codex/team)[1]", "model:codex/team"],
    ["(model:codex/team)(fast)", "model:codex/team"],
    ["[model:codex/team](https://example.com)", "model:codex/team"],
    ["[model:codex/team.]和", "model:codex/team"],
    ["(\u200Emodel:codex/team)和", "model:codex/team"],
    ["[\u200Emodel:codex/team]和", "model:codex/team"],
    ["(see model:codex/team)和", "model:codex/team"],
    ["(see model:codex/team)。", "model:codex/team"],
    ["(try model:codex/team)[1]", "model:codex/team"],
    ["(see model:codex/team)—then", "model:codex/team"],
    ["(see model:codex/team’s)和", "model:codex/team"],
    ["model:codex/team)和", "model:codex/team"],
    ["model:codex/team]和", "model:codex/team"],
    ["(model:codex/team]和", "model:codex/team"],
    ["[model:codex/team)和", "model:codex/team"],
    ["(model:codex/team-v2)和", undefined],
    ["[model:codex/team-v2]和", undefined],
    ["model:codex/team(fast)和", undefined],
    ["model:codex/team[1]和", undefined],
  ])("links the known model in %s", (text, expected) => {
    const known = "model:codex/team";
    expect(composerModelMentionSources(text).includes(known) ? known : undefined).toBe(expected);
    expect(link(text, [known])).toBe(expected);
  });

  it("links adjacent bracketed mentions and mentions whose slug holds balanced brackets", () => {
    const sources = ["model:codex/team", "model:codex/GPT-6.1-Sol[1m]", "model:codex/foo(bar)"];
    const pattern = new RegExp(modelMentionLinkPattern(sources), "gu");
    expect(
      [..."(model:codex/team)和(model:codex/team)".matchAll(pattern)].map((m) => m[0]),
    ).toEqual(["model:codex/team", "model:codex/team"]);
    expect([..."(model:codex/GPT-6.1-Sol[1m])和".matchAll(pattern)].map((m) => m[0])).toEqual([
      "model:codex/GPT-6.1-Sol[1m]",
    ]);
    expect(
      [..."[model:codex/GPT-6.1-Sol[1m]](https://example.com)".matchAll(pattern)].map((m) => m[0]),
    ).toEqual(["model:codex/GPT-6.1-Sol[1m]"]);
    expect([..."[model:codex/GPT-6.1-Sol[1m]]和".matchAll(pattern)].map((m) => m[0])).toEqual([
      "model:codex/GPT-6.1-Sol[1m]",
    ]);
    expect([..."(model:codex/foo(bar))和".matchAll(pattern)].map((m) => m[0])).toEqual([
      "model:codex/foo(bar)",
    ]);
  });

  it("opens with a fixed-width lookbehind, or apps/mobile's renderer drops every text link", () => {
    for (const sources of [["model:codex/team"], ["model:codex/team”", "model:codex/team’s"]]) {
      const [, first] = /\(\?<[=!](.*?)\)/u.exec(modelMentionLinkPattern(sources)) ?? [];
      expect(first).toBeDefined();
      expect(first).not.toMatch(/[*+{]/u);
    }
  });

  it("links a saved model whose name ends in a curly quote or ’s before the shorter one", () => {
    const sources = [
      "model:codex/team",
      "model:codex/team’",
      "model:codex/team’s",
      "model:codex/team”",
    ];
    const pattern = new RegExp(modelMentionLinkPattern(sources), "gu");
    expect(link("model:codex/team’s please", sources)).toBe("model:codex/team’s");
    expect(link("model:codex/team” please", sources)).toBe("model:codex/team”");
    expect([..."(model:codex/team”)和".matchAll(pattern)].map((m) => m[0])).toEqual([
      "model:codex/team”",
    ]);
    expect(
      [..."model:codex/team” please (“model:codex/team”)和".matchAll(pattern)].map((m) => m[0]),
    ).toEqual(["model:codex/team”", "model:codex/team"]);
    expect(
      [..."model:codex/team” please (“\u200Emodel:codex/team”)和".matchAll(pattern)].map(
        (m) => m[0],
      ),
    ).toEqual(["model:codex/team”", "model:codex/team"]);
    expect(
      [..."model:codex/team” please “model:codex/team”".matchAll(pattern)].map((m) => m[0]),
    ).toEqual(["model:codex/team”", "model:codex/team"]);
    expect(
      [..."model:codex/team’ please (‘model:codex/team’)和".matchAll(pattern)].map((m) => m[0]),
    ).toEqual(["model:codex/team’", "model:codex/team"]);
    expect(
      [..."model:codex/team’s please (‘model:codex/team’s)和".matchAll(pattern)].map((m) => m[0]),
    ).toEqual(["model:codex/team’s", "model:codex/team"]);
    expect([..."“model:codex/team’s”".matchAll(pattern)].map((m) => m[0])).toEqual([
      "model:codex/team’s",
    ]);
  });
});

describe("composerModelMentionsToPlainText", () => {
  it("prefers a model saved with a curly tail over the shorter model it also reads as", () => {
    const text = "model:codex/team’s please, “model:codex/team” and model:codex/team” too";
    const labels = (known: Record<string, string>) =>
      composerModelMentionsToPlainText(text, (source) => known[source]);
    expect(labels({ "model:codex/team": "Base" })).toBe("Base’s please, “Base” and Base” too");
    expect(
      labels({
        "model:codex/team": "Base",
        "model:codex/team’s": "Custom",
        "model:codex/team”": "Quoted",
      }),
    ).toBe("Custom please, “Base” and Quoted too");
  });

  it("writes known models as their labels and leaves unknown ones raw", () => {
    const labels = new Map([["model:codex/gpt-6.1", "GPT-6.1"]]);
    expect(
      composerModelMentionsToPlainText(
        "Compare model:codex/gpt-6.1. with model:pi/other",
        (source) => labels.get(source),
      ),
    ).toBe("Compare GPT-6.1. with model:pi/other");
  });
});
