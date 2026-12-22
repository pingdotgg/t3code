import { EnvironmentId } from "@t3tools/contracts";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Component, UiSchema } from "effect/ui";

import { messagesFor } from "../../i18n/messages.ts";
import { I18n } from "../../i18n/I18n.ts";
import { MediaVideoPlayer, MediaVideoPlayerEvents } from "../media/MediaVideoPlayer.ts";
import {
  PullRequestHostMediaNoDeps,
  RefreshPullRequestMedia,
  PullRequestMarkdown,
  pullRequestBodySegments,
} from "./PullRequestMarkdown.ts";

const environmentId = EnvironmentId.make("memory");
const changeRequest = { provider: "github", url: "https://github.com/acme/app/pull/1" };
const attachment =
  "https://github.com/user-attachments/assets/0b9c6d8e-1111-4222-8333-444455556666";

// A URL in `<pre>` and one inside a code span that runs over several lines stay literal; a
// standalone video and a bare image are lifted.
const body = [
  "Before the demo.",
  "",
  "https://example.com/demo.mp4",
  "",
  "https://example.com/shot.png",
  "",
  "<pre>",
  "https://example.com/in-pre.mp4",
  "</pre>",
  "",
  "Use `example",
  "https://example.com/in-span.mp4",
  "end`.",
  "",
  attachment,
].join("\n");

it("lifts standalone media and keeps code URLs literal", () => {
  const segments = pullRequestBodySegments(body);
  assert.deepStrictEqual(
    segments.map((segment) =>
      segment.kind === "attachment" ? `${segment.media}:${segment.url}` : segment.kind,
    ),
    [
      "markdown",
      "video:https://example.com/demo.mp4",
      "image:https://example.com/shot.png",
      "markdown",
      `unknown:${attachment}`,
    ],
  );
  const code = segments[3];
  assert.isTrue(code?.kind === "markdown" && code.text.includes("in-pre.mp4"));
  assert.isTrue(code?.kind === "markdown" && code.text.includes("in-span.mp4"));
});

it("a backtick in a triple-backtick line no longer hides the media below it (#50623)", () => {
  const segments = pullRequestBodySegments(
    ["``` and ` are handled differently now.", "", attachment].join("\n"),
  );
  assert.deepStrictEqual(
    segments.map((segment) =>
      segment.kind === "attachment" ? `${segment.media}:${segment.url}` : segment.kind,
    ),
    ["markdown", `unknown:${attachment}`],
  );
});

it("a body that is one HTML media table keeps its footnotes, as apps/web (#62315)", () => {
  const tableOnly = [
    "<table>",
    "<tr><td>",
    "",
    "Before[^a]",
    "",
    "</td><td>",
    "",
    "https://example.com/after.mp4\n\nAfter[^b]\n\n[^a]: First\n\n[^b]: Second",
    "",
    "</td></tr>",
    "</table>",
  ].join("\n");
  // Split into cells, a cell would cite notes the other defines; the body stays whole instead.
  assert.deepStrictEqual(
    pullRequestBodySegments(tableOnly).map((segment) => segment.kind),
    ["markdown"],
  );
});

const Body = Html.component({
  name: "PullRequestMarkdownHarness",
  props: Schema.Struct({ markdown: Schema.String }),
  model: Schema.Struct({}),
  message: UiSchema.TaggedEnum({}),
  reads: { i18n: I18n },
}).make({
  init: () => ({}),
  update: {},
  view: (h) =>
    PullRequestMarkdown(h, {
      key: "body",
      markdown: h.props.markdown,
      theme: "dark",
      detail: { ...changeRequest, repository: "acme/app", workspaceRoot: "/repo" },
      environmentId,
      m: messagesFor(h.reads.i18n.locale),
    }),
});

// Each block is a WordsMarkdown child, so model mentions in it chip by the catalog above; GitHub
// renders hard line breaks, so each breaks its single newlines, as apps/web's detail panel.
const markdownBlock = (markdown: string) => {
  const blocks = (node: Locator.Node): ReadonlyArray<Locator.Node> => [
    ...(node.props?.["markdown"] === markdown ? [node] : []),
    ...(node.children ?? []).flatMap(blocks),
  ];
  return Locator.make(
    `WordsMarkdown(${JSON.stringify(markdown)})`,
    <N extends Locator.Node>(root: N) =>
      blocks(root).filter(
        (node): node is N =>
          node.props?.["changeRequest"] !== undefined && node.props["lineBreaks"] === true,
      ),
  );
};

it.effect("draws a body's segments in one image gallery, with its videos as players", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(Body, { markdown: body });
    s.expect(Locator.attr("data-image-gallery"))
      .toHaveCount(1)
      .expect(markdownBlock("Before the demo."))
      .toHaveCount(1)
      .expect(markdownBlock("![](https://example.com/shot.png)"))
      .toHaveCount(1)
      .expect(
        markdownBlock(
          [
            "<pre>",
            "https://example.com/in-pre.mp4",
            "</pre>",
            "",
            "Use `example",
            "https://example.com/in-span.mp4",
            "end`.",
          ].join("\n"),
        ),
      )
      .toHaveCount(1);
    // The lifted video is apps/web's player (it mints nothing, so Retry only reloads it).
    s.expect(Locator.tag("video"))
      .toBeAbsent()
      .childEmit(
        MediaVideoPlayer,
        "body:attachment:1:https://example.com/demo.mp4",
        MediaVideoPlayerEvents.RequestedRetry(),
      );
  }),
);

const hostProps = {
  environmentId,
  cwd: "/repo",
  url: attachment,
  fetchUrl: attachment,
  repository: "acme/app",
  label: null,
  probe: true,
  theme: "dark",
  changeRequest,
} as const;

it.effect(
  "an upload the host says is a video plays from its minted URL, and Retry mints again",
  () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PullRequestHostMediaNoDeps, hostProps);
      s.loaded("media", { src: "https://env.test/asset/1", kind: "video" })
        .expect(Locator.tag("video"))
        .toBeAbsent();
      s.childEmit(MediaVideoPlayer, "player", MediaVideoPlayerEvents.RequestedRetry());
      assert.deepStrictEqual(s.pending.at(-1)?.command.args, {
        environmentId,
        cwd: "/repo",
        fetchUrl: attachment,
        repository: "acme/app",
        probe: true,
      });
      s.resolve(RefreshPullRequestMedia, Component.noop);
    }),
);

it.effect("an upload that is neither image nor video links to its host", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(PullRequestHostMediaNoDeps, hostProps);
    s.loaded("media", { src: "https://env.test/asset/1", kind: null })
      .expect(HtmlLocator.role("link", { name: "Open attachment on GitHub" }))
      .toHaveAttribute("href", attachment);
  }),
);
