import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { expect } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { MarkdownMentionElement } from "../../components/thread/MarkdownMention.ts";
import { serializeTableElementToMarkdown } from "@t3tools/shared/markdownClipboard";
import { renderWordsHtml } from "../wordsMarkdown.ts";
import { drawMentionChips, type MarkdownMentions, mentionsInMarkdown } from "./mentions.ts";

const catalog: MarkdownMentions = {
  models: [
    {
      instanceId: "codex",
      model: "gpt-6.1",
      label: "GPT-6.1",
      providerLabel: "Codex",
      driver: "codex",
      providerDisplayName: "Codex",
      iconUrl: "",
      accent: "",
    },
  ],
  skills: [
    { name: "review", label: "Review", description: "Reviews the diff", path: "/s/SKILL.md" },
  ],
};

// Chat markdown as Pierre's words renders it, its mentions then drawn as chat markdown draws them.
const draw = (markdown: string) => {
  const template = document.createElement("template");
  template.innerHTML = renderWordsHtml(markdown, false, false);
  drawMentionChips(template.content, mentionsInMarkdown(markdown, catalog), {
    locale: "",
    canOpen: false,
  });
  const container = document.createElement("div");
  container.append(template.content);
  document.body.append(container);
  return container;
};

const chipsIn = (element: Element | null) =>
  [...(element?.querySelectorAll("t3-markdown-mention") ?? [])].map((chip) =>
    chip.getAttribute("data-markdown-copy"),
  );

it.live("chips model and skill mentions in paragraphs, lists and table cells, never in code", () =>
  Effect.acquireUseRelease(
    Effect.sync(() =>
      draw(
        [
          "Use model:codex/gpt-6.1 with $review here.",
          "",
          "- **$review** then `model:codex/gpt-6.1`",
          "",
          "| Delegate | Score |",
          "| --- | --- |",
          "| model:codex/gpt-6.1 | 9.5/10 |",
          "",
          "```",
          "model:codex/gpt-6.1",
          "```",
        ].join("\n"),
      ),
    ),
    (container) =>
      Effect.gen(function* () {
        expect(chipsIn(container.querySelector("p"))).toEqual(["model:codex/gpt-6.1", "$review"]);
        expect(chipsIn(container.querySelector("li"))).toEqual(["$review"]);
        expect(chipsIn(container.querySelector("td"))).toEqual(["model:codex/gpt-6.1"]);
        expect(chipsIn(container.querySelector("pre"))).toEqual([]);
        expect(container.querySelector("td")?.textContent).not.toContain("model:codex/gpt-6.1");

        // The element mounts apps/web's chip in the cell.
        const cell = page.elementLocator(container.querySelector("td") ?? container);
        yield* Effect.promise(() =>
          expect
            .element(cell.getByRole("button", { name: "Model GPT-6.1. Show details" }))
            .toBeVisible(),
        );
        // apps/web's table copy writes a chip cell as the mention it was written as.
        const table = container.querySelector("table");
        expect(table === null ? "" : serializeTableElementToMarkdown(table)).toBe(
          "| Delegate | Score |\n| --- | --- |\n| model:codex/gpt-6.1 | 9.5/10 |",
        );
      }),
    (container) => Effect.sync(() => container.remove()),
  ).pipe(Effect.provide(MarkdownMentionElement)),
);
