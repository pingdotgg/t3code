import * as Component from "effect/ui/Component";
import * as UiSchema from "effect/ui/UiSchema";
import * as BrowserHost from "effect/ui/html/BrowserHost";
import * as Html from "effect/ui/html/Html";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { describe, expect, it as vitestIt } from "vite-plus/test";

import { I18n } from "../../i18n/I18n.ts";
import { ImageLightbox } from "../../ui/ImageLightbox.ts";
import { Toast } from "../../ui/index.ts";
import { ChatMarkdown, renderWordsHtml, shiftSpeechOffsets } from "../wordsMarkdown.ts";
import { MarkdownServerOrigin } from "./serverOrigin.ts";
import {
  splitMarkdownBlocks,
  splitMarkdownStreamBlocks,
} from "@t3tools/shared/markdownStreamBlocks";
import { makeBrowserApp } from "../../../testkit/PlayApp.ts";

// Whitespace between top-level blocks collapses in the rendered message.
const html = (source: string, offset = 0) => {
  const template = document.createElement("template");
  template.innerHTML = renderWordsHtml(source, false, false, true, source.includes("★ Insight"));
  shiftSpeechOffsets(template.content, offset);
  return template.innerHTML.replace(/>\s+</g, "><").trim();
};

describe("splitMarkdownBlocks", () => {
  vitestIt.each([
    "# Title\n\nFirst paragraph with `code` and **bold**.\n\nSecond [link](https://example.com).",
    "## Step 1: Install\n\n## Step 1: Install\n\n[second](#step-1-install-1)",
    "- one\n- two\n\n- loose three\n\n  continued\n\nAfter the list.",
    "1. first\n\n2. second\n\nText\n\n3) restarted",
    "```ts\nconst a = 1;\n\n\nconst b = 2;\n```\n\nafter\n\n~~~\nx\n\n~~~~\n\ny\n~~~\n\nend",
    "> quote\n\n> another quote\n\n> [!NOTE]\n> alert",
    "| a | b |\n| - | - |\n| 1 | 2 |\n\nAfter the table.",
    "para\n\n    indented code\n\nnext",
    "Setext\n===\n\nnext\n---\n\n- [ ] task\n- [x] done",
    "intro\n\n★ Insight ─────\nfirst\n\n```\n─────\n```\n\n- point\n─────\n\nafter",
    "Note: <details><summary>More</summary>\n\nBody</details>",
    "Hi <center>x\n\nb</center> c",
    '## `foo`\n\nSee <a id="foo">x</a>\n\n[foo](#foo)',
    "If x < y, continue.\n\nSelect this paragraph.\n\n```html\n<div>\n\n</div>\n```\n\nDone.",
    "## Review\n\nIntro\n\n- one\n- two\n-  \n\n- three\n-\n---",
  ])("renders each block as the whole text renders it, at every streamed prefix: %j", (text) => {
    for (let end = 0; end <= text.length; end++) {
      const source = text.slice(0, end);
      const blocks = splitMarkdownBlocks(source) ?? [source];
      expect(blocks.join("")).toBe(source);
      let offset = 0;
      const drawn = blocks.map((block) => {
        const piece = html(block, offset);
        offset += block.length;
        return piece;
      });
      expect(drawn.join("")).toBe(html(source));
    }
  });

  vitestIt(
    "keeps the finished blocks while a later chunk only grows the tail, as apps/web (#56520)",
    () => {
      splitMarkdownBlocks("# One\n\n## Two\n\n");
      const first = splitMarkdownStreamBlocks("# One\n\n## Two\n\nPara");
      const second = splitMarkdownStreamBlocks("# One\n\n## Two\n\nParagraph continues");
      expect(first).toEqual({
        finished: ["# One\n\n", "## Two\n\n"],
        finishedLength: "# One\n\n## Two\n\n".length,
        tail: "Para",
      });
      expect(second?.finished).toBe(first?.finished);
      expect(second?.finishedLength).toBe(first?.finishedLength);
      expect(second?.tail).toBe("Paragraph continues");
      expect(splitMarkdownBlocks("# One\n\n## Two\n\nPara")).toEqual([
        "# One\n\n",
        "## Two\n\n",
        "Para",
      ]);
    },
  );
});

const INTRO = "## Review notes\n\nPreserve this sentence.\n\n";
const STEPS = [
  INTRO,
  `${INTRO}Steps.\n\n- Review`,
  `${INTRO}Steps.\n\n- Review settings.\n`,
  // A dash under a dash item could underline it as a heading, until it reads as the next item.
  `${INTRO}Steps.\n\n- Review settings.\n-`,
  `${INTRO}Steps.\n\n- Review settings.\n- Ship it.\n\n\`\`\`ts\nconst done = true;\n\`\`\`\n\nDone.`,
];

const HostMessage = UiSchema.TaggedEnum({ Streamed: { step: Schema.Number } });

// The streamed reply beside the same text drawn whole, which it must match.
const Host = Html.component({
  name: "StreamedMarkdownHost",
  model: Schema.Struct({ markdown: Schema.String }),
  message: HostMessage,
})
  .make({
    init: () => ({ markdown: "" }),
    update: { Streamed: ($, { step }) => $.evolve({ markdown: STEPS[step] ?? "" }) },
    view: (h, model) =>
      I18n(h, {
        props: {},
        view: () =>
          Toast.Provider(h, {
            children: [
              ...STEPS.map((_, step) =>
                h.button
                  .key(`step:${step}`)
                  .attr("data-step", String(step))
                  .on("click", () => HostMessage.Streamed({ step })),
              ),
              ...(["streamed", "whole"] as const).map((kind) =>
                h.div
                  .key(kind)
                  .attr("data-kind", kind)
                  .children(
                    ChatMarkdown(h, {
                      key: kind,
                      props: {
                        markdown: model.markdown,
                        theme: "dark",
                        className: "t3-words-markdown t3-chat-markdown",
                        findText: false,
                        insights: true,
                        ...(kind === "streamed" ? { streaming: true } : {}),
                      },
                    }),
                  ),
              ),
            ],
          }),
      }),
  })
  .pipe(Component.provide(ImageLightbox.layer));

it.live("a streamed reply keeps its finished blocks drawn, so a selection in them survives", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const container = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement("div"))),
        (element) => Effect.sync(() => element.remove()),
      );
      yield* Layer.build(BrowserHost.mount(Host, {}, container));
      const drawn = (kind: string) =>
        container.querySelector(`[data-kind='${kind}'] .t3-chat-markdown`)?.innerHTML ?? null;
      const stream = (step: number) =>
        Effect.promise(async () => {
          const button = container.querySelector<HTMLButtonElement>(`[data-step='${step}']`);
          if (button === null) throw new Error("no stream button");
          const before = drawn("whole");
          button.click();
          // The whole text has drawn this step once its markup changes.
          await expect
            .poll(() => drawn("whole") !== before && drawn("whole")?.includes("<h2"))
            .toBe(true);
          await expect.poll(() => drawn("streamed")).toBe(drawn("whole"));
        });
      yield* stream(0);
      const sentence = container.querySelector("[data-kind='streamed'] p");
      const text = sentence?.firstChild;
      if (!sentence || !text) throw new Error("no sentence");
      document.getSelection()?.setBaseAndExtent(text, 0, text, 8);
      for (let step = 1; step < STEPS.length; step++) {
        yield* stream(step);
        expect(sentence.isConnected).toBe(true);
        expect(document.getSelection()?.toString()).toBe("Preserve");
      }
    }),
  ).pipe(Effect.provide(makeBrowserApp())),
);

const OriginMessage = UiSchema.TaggedEnum({ ResolvedOrigin: {} });

// A reply drawn before its server's origin is known, which a button then supplies.
const LateOriginHost = Html.component({
  name: "LateOriginMarkdownHost",
  model: Schema.Struct({ origin: Schema.NullOr(Schema.String) }),
  message: OriginMessage,
})
  .make({
    init: () => ({ origin: null }),
    update: { ResolvedOrigin: ($) => $.evolve({ origin: () => "http://server.test" }) },
    view: (h, model) =>
      I18n(h, {
        props: {},
        view: () =>
          Toast.Provider(h, {
            children: [
              h.button.key("origin").on("click", () => OriginMessage.ResolvedOrigin()),
              MarkdownServerOrigin(h, {
                key: "origin-provider",
                props: { origin: model.origin },
                view: () =>
                  ChatMarkdown(h, {
                    key: "reply",
                    props: {
                      // Servers name their environment with a UUID, which marks a short thread path.
                      markdown:
                        "Preserve this sentence.\n\nSee [the thread](http://server.test/4f7c2a9e-1b3d-4e5f-8a6b-9c0d1e2f3a4b/thread-1).",
                      theme: "dark",
                      className: "t3-words-markdown t3-chat-markdown",
                      findText: false,
                    },
                  }),
              }),
            ],
          }),
      }),
  })
  .pipe(Component.provide(ImageLightbox.layer));

it.live(
  "a server origin that arrives after a reply draws redraws only its thread links, so a selection survives",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const container = yield* Effect.acquireRelease(
          Effect.sync(() => document.body.appendChild(document.createElement("div"))),
          (element) => Effect.sync(() => element.remove()),
        );
        yield* Layer.build(BrowserHost.mount(LateOriginHost, {}, container));
        const link = () => container.querySelector(".t3-chat-markdown a");
        yield* Effect.promise(() =>
          expect
            .poll(() => link()?.getAttribute("href"))
            .toBe("http://server.test/4f7c2a9e-1b3d-4e5f-8a6b-9c0d1e2f3a4b/thread-1"),
        );
        const sentence = container.querySelector(".t3-chat-markdown p")!;
        const text = sentence.firstChild!;
        document.getSelection()?.setBaseAndExtent(text, 0, text, 8);
        container.querySelector("button")!.click();
        yield* Effect.promise(() => expect.poll(() => link()?.getAttribute("href")?.[0]).toBe("/"));
        expect(link()?.classList.contains("t3-chat-thread-link")).toBe(true);
        expect(sentence.isConnected).toBe(true);
        expect(sentence.firstChild).toBe(text);
        expect(document.getSelection()?.toString()).toBe("Preserve");
      }),
    ).pipe(Effect.provide(makeBrowserApp())),
);
