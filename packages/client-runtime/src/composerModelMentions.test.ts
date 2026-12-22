import { describe, expect, it, vi } from "vite-plus/test";

import {
  collectComposerModelMentions,
  composerModelMentionsToPlainText,
  openingPromptParagraph,
  promptModelMentionsToPlainText,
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
import { threadTitleTextFromPrompt } from "./operations/threadTitle.ts";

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
      // Cyrillic х + combining diaeresis has no precomposed form and is not folded, so the mark stays inside the word.
      { id: "cyrillic", name: "Х\u0308уз", driverKind: "pi", providerDisplayName: "Pi" },
    ];
    const rankAccented = (query: string) =>
      rankComposerModelMentions(accented, query, (model) => model).map((model) => model.id);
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

describe("composerModelMentionsToPlainText", () => {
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

describe("promptModelMentionsToPlainText", () => {
  const mention = "model:codex/gpt-6.1";
  const context = `[Debug ${mention} syntax](t3-context://v1/thread/ctx-1)`;
  it.each([
    ["prose", `Ask ${mention}, (${mention}).`, "Ask gpt-6.1, (gpt-6.1)."],
    ["an unlisted model", "Read data model:a/b", "Read data model:a/b"],
    ["a context label", `See ${context} with ${mention}`, `See ${context} with gpt-6.1`],
    [
      "inline code",
      `Type \`use ${mention}\` for ${mention}`,
      `Type \`use ${mention}\` for gpt-6.1`,
    ],
    [
      "a fence",
      `Check:\n~~~\n${mention}\n~~~\n${mention}`,
      `Check:\n~~~\n${mention}\n~~~\ngpt-6.1`,
    ],
  ])("rewrites listed models only in prose: %s", (_name, prompt, expected) => {
    expect(
      promptModelMentionsToPlainText(prompt, (source, { model }) =>
        source === mention ? model : undefined,
      ),
    ).toBe(expected);
  });

  it("reads a prompt's first line from its opening paragraph alone", () => {
    const opening = openingPromptParagraph(`\n \n  Type \`use ${mention}\nhere\` now\r\n\r\nThen`);
    expect(opening).toBe(`  Type \`use ${mention}\nhere\` now\r`);
    expect(promptModelMentionsToPlainText(opening, () => "gpt-6.1")).toBe(opening);
  });

  it("titles an unsent draft with only the models its environment lists", () => {
    const draft = `Ask ${mention} about model:a/b`;
    expect(threadTitleTextFromPrompt(draft, undefined, new Set([mention]))).toBe(
      "Ask gpt-6.1 about model:a/b",
    );
    expect(threadTitleTextFromPrompt(draft)).toBe("Ask gpt-6.1 about b");
  });
});
