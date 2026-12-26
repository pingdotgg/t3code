import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as HtmlScene from "effect/ui/html/testing/HtmlScene";
import * as TestGlobalEvents from "effect/ui/html/testing/TestGlobalEvents";
import * as TestHtmlHost from "effect/ui/html/testing/TestHtmlHost";
import * as TestHost from "effect/ui/testing/TestHost";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { MarkdownVideo, MarkdownVideoEvents } from "./MarkdownVideo.ts";
import { MediaVideoPlayer, MediaVideoPlayerEvents } from "./MediaVideoPlayer.ts";

// `<t3-markdown-video>` as chat markdown writes it for `![clip](http://localhost:5963/clip.mp4)`.
const props = {
  src: "http://localhost:5963/clip.mp4",
  label: "clip",
  originalUrl: "http://localhost:5963/clip.mp4",
  unavailable: "false",
  reason: "",
  width: "",
  height: "",
  locale: "",
} as const;

const testLayer = Layer.mergeAll(TestGlobalEvents.layer, TestHtmlHost.layer()).pipe(
  Layer.provideMerge(TestHost.layer()),
);

it.effect("a video in chat markdown plays in apps/web's player", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(MarkdownVideo, props);
    yield* play.expect(HtmlLocator.label("clip")).toHaveAttribute("controls", "");
    yield* play.expect(HtmlLocator.label("clip")).toHaveAttribute("src", props.src);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("a host video waits in the player's frame while its URL is minted", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(MarkdownVideo, { ...props, src: "", originalUrl: "" });
    yield* play.expect(HtmlLocator.role("status", { name: "Loading video" })).toExist();
  }).pipe(Effect.provide(testLayer)),
);

it.effect("a host video that could not be minted is unavailable and offers Retry", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(MarkdownVideo, {
      ...props,
      src: "",
      originalUrl: "",
      unavailable: "true",
    });
    yield* play.expect(HtmlLocator.role("alert")).toHaveText(/^Video unavailable · clip/);
    yield* play.expect(HtmlLocator.role("button", { name: "Retry video" })).toExist();
  }).pipe(Effect.provide(testLayer)),
);

it.effect("the player's Retry asks the message to mint the URL again", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(MarkdownVideo, { ...props, unavailable: "true", src: "" });
    s.childEmit(MediaVideoPlayer, "player", MediaVideoPlayerEvents.RequestedRetry()).emitted(
      MarkdownVideoEvents.RequestedRetry(),
    );
  }),
);

it.effect("a host video this connection cannot read says why, and offers no Retry", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(MarkdownVideo, {
      ...props,
      src: "",
      originalUrl: "",
      unavailable: "true",
      reason: "missing-file-access",
    });
    yield* play
      .expect(HtmlLocator.role("alert"))
      .toHaveText(
        "Video unavailable · clip · This connection cannot read host files. Pair again with a new link to view it.",
      );
    yield* play.expect(HtmlLocator.role("button", { name: "Retry video" })).toBeAbsent();
  }).pipe(Effect.provide(testLayer)),
);
