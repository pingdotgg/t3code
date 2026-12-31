import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HandoffMedia from "./HandoffMedia.ts";

it.effect("relinks every form an image is written in, and leaves code samples alone", () =>
  Effect.gen(function* () {
    const relink = yield* HandoffMedia.loadRelink;
    const md = [
      'Hi ![a](/tmp/shot\\(1\\).png "t") and ![b][r] ![s](</tmp/a b.png>) ![é](/tmp/%C3%A9.png)',
      "",
      "[r]: /tmp/ref.png",
      "",
      "```\n![c](/tmp/ref.png)\n```",
      "",
      '<p><img src = "/tmp/A&amp;.png" width="5"></p>',
      "",
      '<img src="/tmp/A.png"><img src="/tmp/a.png">',
      "",
      '<picture><source media="(prefers-color-scheme: dark)" srcset="/tmp/d.png"><img src="/tmp/l.png"></picture>',
      "",
      "> quote ![q](/tmp/q.png)",
    ].join("\n");
    const { chatMarkdownImageSources } = yield* Effect.promise(
      () => import("@t3tools/shared/markdownPipeline"),
    );
    const sources = chatMarkdownImageSources(md);
    const targets = new Map(sources.map((s, i) => [s, `/new/${i}.png`]));
    const { text, used } = relink(md, targets);
    assert.include(text, "```\n![c](/tmp/ref.png)\n```");
    assert.equal(used.size, targets.size);
    assert.deepEqual(
      chatMarkdownImageSources(text).filter((s) => !s.startsWith("/new/")),
      [],
    );
  }),
);
