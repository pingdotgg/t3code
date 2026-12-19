import {
  HtmlLocator,
  HtmlPlay,
  HtmlScene,
  TestGlobalEvents,
  TestHtmlHost,
} from "effect/ui/html/testing";
import { TestHost } from "effect/ui/testing";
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

it.effect("a video written as <img width height> keeps that size, inside chat's bounds", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(MarkdownVideo, { ...props, width: "837", height: "400" });
    const size =
      "width:837px;height:auto;aspect-ratio:837 / 400;max-width:min(100%, 30rem, 62.775rem)";
    yield* play.expect(HtmlLocator.label("clip")).toHaveAttribute("style", size);
    const loading = yield* HtmlPlay.make(MarkdownVideo, {
      ...props,
      src: "",
      width: "837",
      height: "400",
    });
    // The loading frame takes the same box, so nothing jumps when the URL arrives.
    yield* loading
      .expect(HtmlLocator.role("status", { name: "Loading video" }))
      .toHaveAttribute("style", size);
  }).pipe(Effect.provide(testLayer)),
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
