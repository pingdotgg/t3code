import { describe, expect, it, vi } from "vite-plus/test";

import {
  collectComposerModelMentions,
  formatComposerModelMention,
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
  return rankComposerModelMentions(models, query, (model) => model).map((model) => model.id);
}

describe("rankComposerModelMentions", () => {
  it.each([""])("offers no models for a bare or separator-only @%s", (query) => {
    expect(rank(query)).toEqual([]);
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
    expect(rankComposerModelMentions([candidate], candidate.slug, (model) => model)).toEqual([
      candidate,
    ]);
  });

  it("matches accents by meaning, not encoding, and keeps marks inside words", () => {
    const accented = [
      { id: "cafe", name: "Caf\u00e9 Pro", driverKind: "pi", providerDisplayName: "Pi" },
      // x + combining diaeresis has no precomposed form, so the mark stays inside the word.
      { id: "xyz", name: "X\u0308yz", driverKind: "pi", providerDisplayName: "Pi" },
    ];
    const rankAccented = (query: string) =>
      rankComposerModelMentions(accented, query, (model) => model).map((model) => model.id);
    expect(rankAccented("cafe\u0301")).toEqual(["cafe"]);
    expect(rankAccented("yz")).toEqual([]);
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
        delimiterEnd: 33,
      },
      {
        instanceId: "codex",
        model: "gpt-5.4",
        source: "model:codex/gpt-5.4",
        start: 40,
        end: 59,
        delimiterEnd: 59,
      },
    ]);
  });

  it.each([
    ["**use model:codex/gpt-6.1** next", "gpt-6.1", "**"],
    ["**use model:codex/gpt-6.1**—see", "gpt-6.1", "**"],
    ["**use model:codex/gpt-6.1**。", "gpt-6.1", "**"],
    ["~~*use model:codex/gpt-6.1*~~ next", "gpt-6.1", "*~~"],
    // Only a run that closes styling ends the slug: these are part of the model's name.
    ["use model:local/my*model next", "my*model", ""],
    ["use model:local/qwen~~ next", "qwen~~", ""],
    ["use model:local/star** next", "star**", ""],
    ["**bold** model:local/star** next", "star**", ""],
    // Styling that opens inside the name is not around the mention.
    ["use model:local/foo*bar* next", "foo*bar*", ""],
    ["use model:local/foo~~bar~~ next", "foo~~bar~~", ""],
    ["**use model:local/foo*bar* now** next", "foo*bar*", ""],
    ["**use model:local/foo~~bar~~** next", "foo~~bar~~", "**"],
    ["**use model:local/foo*bar*** next", "foo*bar*", "**"],
  ])("ends the slug at a closing delimiter run only: %s", (text, model, run) => {
    const [mention] = collectComposerModelMentions(text);
    expect(mention?.model).toBe(model);
    expect(text.slice(mention!.end, mention!.delimiterEnd)).toBe(run);
  });

  it("parses a line once however many delimiter runs its slugs hold", () => {
    const text = `**use model:local/${"a~".repeat(20_000)} model:local/b** next`;
    // Reparsing the line for each run would take this past the test timeout.
    expect(collectComposerModelMentions(text).map((mention) => mention.model)).toEqual([
      "a~".repeat(20_000),
      "b",
    ]);
  });

  it.each([
    ["(model:codex/gpt-6.1).", ["codex/gpt-6.1"]],
    ["(model:codex/GPT-6.1-Sol[1m]).", ["codex/GPT-6.1-Sol[1m]"]],
    ["[model:codex/gpt-5.4](https://example.com)", ["codex/gpt-5.4"]],
    ["(model:codex/gpt-5.4)(fast)", ["codex/gpt-5.4"]],
    ["(model:codex/gpt-5.4)[1]", ["codex/gpt-5.4"]],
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
