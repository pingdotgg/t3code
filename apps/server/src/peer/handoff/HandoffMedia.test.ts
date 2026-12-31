import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HandoffMedia from "./HandoffMedia.ts";

it.effect(
  "relinks a picture's variants, bracketed alt text and a reply with a byte order mark",
  () =>
    Effect.gen(function* () {
      const relink = yield* HandoffMedia.loadRelink;
      const picture = (dark: string, light: string, fallback: string) =>
        `<picture><source media="(prefers-color-scheme: dark)" srcset="${dark}"><source media="(prefers-color-scheme: light)" srcset="${light}"><img src="${fallback}"></picture>`;
      const targets = new Map([
        ["/tmp/dark.png", "/a/much/longer/directory/dark.png"],
        ["/tmp/light.png", "/a/much/longer/directory/light.png"],
        ["/tmp/fallback.png", "/f.png"],
      ]);
      assert.equal(
        relink(`${picture("/tmp/dark.png", "/tmp/light.png", "/tmp/fallback.png")} tail`, targets)
          .text,
        `${picture(
          "/a/much/longer/directory/dark.png",
          "/a/much/longer/directory/light.png",
          "/f.png",
        )} tail`,
      );
      assert.equal(
        relink("\uFEFFx ![arr[0]](/tmp/fallback.png) y", targets).text,
        "\uFEFFx ![arr[0]](</f.png>) y",
      );
      const nested = `${"<div>".repeat(10_000)}<img src="/tmp/fallback.png">`;
      assert.doesNotThrow(() => relink(nested, targets));
    }),
);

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
