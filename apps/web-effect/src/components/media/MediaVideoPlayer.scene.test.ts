import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlScene from "effect/ui/html/testing/HtmlScene";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { AttachVideo, MediaVideoPlayer, showFirstFrame } from "./MediaVideoPlayer.ts";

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
