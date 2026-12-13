import { describe, expect, it, vi } from "vite-plus/test";

import {
  collectComposerModelMentionCandidates,
  collectComposerModelMentions,
  composerModelMentionLinkPattern,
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
    ["（model:codex/gpt-5.4）", ["codex/gpt-5.4"]],
    ["（model:codex/gpt-5.4）（model:claude/opus）", ["codex/gpt-5.4", "claude/opus"]],
    ["〘model:codex/gpt-5.4〙〚model:claude/opus〛", ["codex/gpt-5.4", "claude/opus"]],
    ["对比 model:codex/gpt-5.4、model:claude/opus。", ["codex/gpt-5.4", "claude/opus"]],
    ["“model:codex/gpt-5.4”", ["codex/gpt-5.4"]],
    ["‘model:codex/gpt-5.4’", ["codex/gpt-5.4"]],
    ["استخدم،model:codex/gpt-5.4؟", ["codex/gpt-5.4"]],
    ["use model:codex/gpt-5.4…", ["codex/gpt-5.4"]],
    ["model:codex/team＋preview ", ["codex/team＋preview"]],
    ["（model:codex/foo（bar））", ["codex/foo（bar）"]],
    ["model:codex/beta’preview ", ["codex/beta’preview"]],
    ["foo:model:codex/gpt-5.4", []],
  ])("bounds the reference in %s", (text, expected) => {
    const { mentions, rescans } = (() => {
      using split = vi.spyOn(String.prototype, "split");
      const mentions = collectComposerModelMentions(text);
      return { mentions, rescans: split.mock.calls.length };
    })();
    expect(mentions.map(({ instanceId, model }) => `${instanceId}/${model}`)).toEqual(expected);
    expect(rescans).toBeLessThanOrEqual(expected.length * 4);
  });

  it("prefers exact configured custom model slugs containing punctuation before prose fallback", () => {
    const known = new Set([
      "codex/team",
      "codex/team：preview",
      "codex/beta’",
      "codex/：preview",
      "claude/opus",
    ]);
    const isKnownModel = (instanceId: string, model: string) => known.has(`${instanceId}/${model}`);
    expect(
      collectComposerModelMentions(
        "对比（model:codex/team：preview）、model:codex/beta’ model:codex/team：preview… model:codex/：preview ",
        { isKnownModel },
      ).map(({ instanceId, model }) => `${instanceId}/${model}`),
    ).toEqual(["codex/team：preview", "codex/beta’", "codex/team：preview", "codex/：preview"]);
    expect(
      collectComposerModelMentions("请用 model:codex/team：解释一下", { isKnownModel }).map(
        ({ instanceId, model }) => `${instanceId}/${model}`,
      ),
    ).toEqual(["codex/team"]);
    expect(
      collectComposerModelMentionCandidates(
        "model:codex/team：preview model:codex/beta’ model:codex/：preview ",
      ),
    ).toEqual(
      expect.arrayContaining([
        "model:codex/team",
        "model:codex/team：preview",
        "model:codex/beta’",
        "model:codex/：preview",
      ]),
    );
    const linkRegex = new RegExp(
      composerModelMentionLinkPattern([
        "model:codex/team",
        "model:codex/team：preview",
        "model:codex/beta’",
      ])!,
      "u",
    );
    expect(linkRegex.exec("请用（model:codex/team：preview）")?.[0]).toBe(
      "model:codex/team：preview",
    );
    expect(linkRegex.exec("model:codex/beta’ ")?.[0]).toBe("model:codex/beta’");
    expect(linkRegex.test("model:codex/team’éclair")).toBe(false);
    expect(linkRegex.exec("‘model:codex/team’继续")?.[0]).toBe("model:codex/team");
    expect(linkRegex.exec("model:codex/team’。")?.[0]).toBe("model:codex/team");
    const withEllipsisId = (instanceId: string, model: string) =>
      instanceId === "codex" &&
      (model === "team" || model === "team：preview" || model === "team：preview…");
    expect(
      collectComposerModelMentions("model:codex/team：preview……", {
        isKnownModel: withEllipsisId,
      }).map(({ instanceId, model }) => `${instanceId}/${model}`),
    ).toEqual(["codex/team：preview…"]);
    expect(collectComposerModelMentionCandidates("model:codex/team：preview……")).toContain(
      "model:codex/team：preview…",
    );

    for (const [slug, suffix] of [
      ["team：" + "preview".repeat(40), " "],
      ["a：".repeat(20) + "b", "：解释"],
      ["team：model:v1", " "],
    ] as const) {
      const text = `model:codex/${slug}${suffix}`;
      expect(
        collectComposerModelMentions(text, {
          isKnownModel: (instanceId, model) => instanceId === "codex" && model === slug,
        }).map(({ model }) => model),
      ).toEqual([slug]);
      expect(collectComposerModelMentionCandidates(text)).toContain(`model:codex/${slug}`);
    }
  });
});
