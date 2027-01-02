import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as HtmlScene from "effect/ui/html/testing/HtmlScene";
import * as TestGlobalEvents from "effect/ui/html/testing/TestGlobalEvents";
import * as TestHost from "effect/ui/testing/TestHost";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { MarkdownMention, MarkdownMentionEvents } from "./MarkdownMention.ts";

// `<t3-markdown-mention>` as chat markdown writes it for `model:codex/gpt-6.1` and `$review`.
const model = {
  kind: "model",
  label: "GPT-6.1",
  source: "model:codex/gpt-6.1",
  locale: "",
  providerLabel: "Codex",
  driver: "codex",
  providerDisplayName: "Codex",
  iconUrl: "",
  accent: "",
  description: "",
  path: "",
  canOpen: "false",
} as const;

const skill = {
  ...model,
  kind: "skill",
  label: "Review",
  source: "$review",
  providerLabel: "",
  driver: "",
  providerDisplayName: "",
  description: "Reviews the diff",
  path: "/skills/review/SKILL.md",
  canOpen: "true",
} as const;

const testLayer = TestGlobalEvents.layer.pipe(Layer.provideMerge(TestHost.layer()));

it.effect("a model mention is a chip that shows its model and provider", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(MarkdownMention, model);
    const chip = HtmlLocator.role("button", { name: "Model GPT-6.1. Show details" });
    yield* play.expect(chip).toHaveText("GPT-6.1");
    yield* play.expect(chip).toHaveAttribute("data-markdown-copy", "model:codex/gpt-6.1");
    yield* play.click(chip);
    yield* play
      .expect(HtmlLocator.role("dialog", { name: "Model GPT-6.1" }))
      .toHaveText("Model GPT-6.1GPT-6.1Codexmodel:codex/gpt-6.1");
  }).pipe(Effect.provide(testLayer)),
);

it.effect("a skill mention's details open its instructions beside the thread", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(MarkdownMention, skill);
    yield* play.click(HtmlLocator.role("button", { name: "Skill Review. Show details" }));
    yield* play
      .expect(HtmlLocator.role("dialog", { name: "Skill Review" }))
      .toHaveText("Skill ReviewReviewReviews the diffView instructions");
    yield* play.expect(HtmlLocator.role("button", { name: "View instructions" })).toExist();

    const s = yield* HtmlScene.make(MarkdownMention, skill);
    s.given(() => ({ open: true }))
      .click(HtmlLocator.role("button", { name: "View instructions" }))
      .emitted(MarkdownMentionEvents.RequestedSkillInstructions());
  }).pipe(Effect.provide(testLayer)),
);
