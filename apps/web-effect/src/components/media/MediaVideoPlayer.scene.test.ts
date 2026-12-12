import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  AttachVideo,
  MediaVideoPlayer,
  MediaVideoPlayerEvents,
  showFirstFrame,
} from "./MediaVideoPlayer.ts";

const props = {
  src: "https://example.com/demo.mp4",
  label: "demo",
  originalUrl: "https://example.com/demo.mp4",
} as const;

it.effect("plays with native controls and loads metadata once near the viewport", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(MediaVideoPlayer, props);
    s.expect(HtmlLocator.label("demo"))
      .toHaveAttribute("controls", "")
      .expect(HtmlLocator.label("demo"))
      .toHaveAttribute("preload", "none")
      .expectMount(AttachVideo({ observe: true }))
      .mounted(AttachVideo, "near")
      .expect(HtmlLocator.label("demo"))
      .toHaveAttribute("preload", "metadata")
      .expectMount(AttachVideo({ observe: false }));
  }),
);

it.effect("waits in a placeholder while its URL is minted", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(MediaVideoPlayer, { ...props, src: null });
    s.expect(HtmlLocator.role("status", { name: "Loading video" }))
      .toExist()
      .expect(HtmlLocator.role("alert"))
      .toBeAbsent();
  }),
);

it.effect("a video that fails says so, links out, and Retry reloads it", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(MediaVideoPlayer, props);
    s.expectMount(AttachVideo({ observe: true }))
      .fire(HtmlLocator.label("demo"), "error")
      .expect(HtmlLocator.role("alert"))
      .toHaveText(/^Video unavailable · demo/)
      .expect(HtmlLocator.role("link", { name: "Open original" }))
      .toHaveAttribute("href", props.src)
      .click(HtmlLocator.role("button", { name: "Retry video" }))
      .expect(HtmlLocator.role("alert"))
      .toBeAbsent()
      .expect(HtmlLocator.label("demo"))
      .toHaveAttribute("src", props.src)
      .expectMount(AttachVideo({ observe: true }))
      .emitted(MediaVideoPlayerEvents.RequestedRetry());
  }),
);

it.effect("a source that could not be minted offers Retry only when its owner can mint again", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(MediaVideoPlayer, {
      ...props,
      src: null,
      sourceFailed: true,
      originalUrl: undefined,
    });
    s.expect(HtmlLocator.role("alert"))
      .toExist()
      .expect(HtmlLocator.role("button", { name: "Retry video" }))
      .toBeAbsent();
    const retryable = yield* HtmlScene.make(MediaVideoPlayer, {
      ...props,
      src: null,
      sourceFailed: true,
      retryable: true,
    });
    retryable
      .expect(HtmlLocator.role("button", { name: "Retry video" }))
      .toExist()
      .expect(HtmlLocator.role("link", { name: "Open original" }))
      .toExist();
  }),
);

it("a preview without a frame seeks to frame 0, not 0.1s, and one with a frame stays put (#53191)", () => {
  const video = (readyState: number) => {
    const seeks: Array<number> = [];
    return {
      seeks,
      video: {
        autoplay: false,
        paused: true,
        seeking: false,
        played: { length: 0, start: () => 0, end: () => 0 },
        duration: 12,
        readyState,
        src: "https://example.com/demo.mp4",
        get currentTime() {
          return 0;
        },
        set currentTime(time: number) {
          seeks.push(time);
        },
      },
    };
  };
  const bare = video(1);
  showFirstFrame(bare.video);
  assert.deepStrictEqual(bare.seeks, [0]);
  const painted = video(2);
  showFirstFrame(painted.video);
  assert.deepStrictEqual(painted.seeks, []);
});
