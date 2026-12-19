import { assert, it } from "@effect/vitest";
import { ProviderInstanceId, type ServerConfig } from "@t3tools/contracts";

import { markdownMentionsOf, mentionSegments, mentionsInMarkdown } from "./mentions.ts";

const codex = ProviderInstanceId.make("codex");

// Only the fields the mention catalog reads.
const config = {
  providers: [
    {
      instanceId: codex,
      driver: "codex",
      displayName: "Codex",
      enabled: true,
      models: [{ slug: "gpt-6.1", name: "GPT-6.1", isCustom: false, capabilities: null }],
      skills: [
        {
          name: "review",
          displayName: "Review",
          description: "Reviews the diff",
          path: "/skills/review/SKILL.md",
          enabled: true,
        },
      ],
    },
  ],
} as unknown as ServerConfig;

const catalog = markdownMentionsOf(config, codex, "/repo");

const chips = (text: string) =>
  mentionSegments(text, mentionsInMarkdown(text, catalog) ?? { models: [], skills: [] }).map(
    (segment) => (typeof segment === "string" ? segment : `[${segment.kind}:${segment.source}]`),
  );

it("a model mention in a table row draws as a chip, as in a paragraph", () => {
  const markdown =
    "Use model:codex/gpt-6.1 here.\n\n| Delegate | Score |\n| --- | --- |\n| model:codex/gpt-6.1 | 9.5/10 |";
  const mentions = mentionsInMarkdown(markdown, catalog);
  assert.deepStrictEqual(
    mentions?.models.map((model) => [model.label, model.providerLabel]),
    [["GPT-6.1", "Codex"]],
  );
  // A table cell's text, as the cell holds it.
  assert.deepStrictEqual(chips("model:codex/gpt-6.1"), ["[model:model:codex/gpt-6.1]"]);
  assert.deepStrictEqual(chips("Use model:codex/gpt-6.1 here."), [
    "Use ",
    "[model:model:codex/gpt-6.1]",
    " here.",
  ]);
});

it("a skill of the thread's provider draws as a chip, even bold; unknown names stay text", () => {
  assert.deepStrictEqual(chips("Run $review then $deploy"), [
    "Run ",
    "[skill:$review]",
    " then $deploy",
  ]);
  // `**$review**`: the bold text is the skill alone.
  assert.strictEqual(mentionsInMarkdown("**$review**", catalog)?.skills[0]?.label, "Review");
  assert.strictEqual(mentionsInMarkdown("model:codex/unknown and $deploy", catalog), undefined);
});

it("after a reload, a skill named in the last folder scan still chips, with no file to open", () => {
  // A provider that lists skills per folder has none until this folder's scan answers.
  const unscanned = {
    providers: [{ ...config.providers[0]!, skills: [] }],
  } as unknown as ServerConfig;
  const retained = [
    { instanceId: codex, checkedAt: "2026-12-17T10:00:00.000Z", skills: [{ name: "deploy" }] },
  ] as Parameters<typeof markdownMentionsOf>[3];
  assert.isUndefined(mentionsInMarkdown("$deploy", markdownMentionsOf(unscanned, codex, "/repo")));
  const kept = mentionsInMarkdown(
    "$deploy",
    markdownMentionsOf(unscanned, codex, "/repo", retained),
  );
  assert.deepStrictEqual(kept?.skills, [
    { name: "deploy", label: "deploy", description: null, path: "" },
  ]);
});
