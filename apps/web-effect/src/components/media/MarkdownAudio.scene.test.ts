import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { audioSrc } from "../../lib/markdown/images.ts";
import { ObserveVisibleAnimation } from "../../lib/visibleAnimation.ts";
import { AttachAudio, MarkdownAudio, MarkdownAudioEvents, ObserveInView } from "./MarkdownAudio.ts";

// `<t3-markdown-audio>` as chat markdown writes it for `![voice](http://localhost:5963/voice.mp3)`.
const props = {
  src: "http://localhost:5963/voice.mp3",
  name: "voice.mp3",
  unavailable: "false",
  openable: "false",
  locale: "",
} as const;

it.effect("audio in chat markdown loads once in view, then plays and pauses in its chip", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(MarkdownAudio, props);
    s.expect(Locator.tag("audio"))
      .toBeAbsent()
      .expect(HtmlLocator.role("button", { name: "Loading voice.mp3" }))
      .toBeDisabled()
      .expectMount(ObserveInView({}))
      .mounted(ObserveInView, "visible")
      .emitted(MarkdownAudioEvents.RequestedAudioSource())
      .expect(HtmlLocator.label("voice.mp3"))
      .toHaveAttribute("src", props.src)
      // The spinner animates only while it is on screen.
      .expectMount(ObserveVisibleAnimation({}))
      .expectMount(AttachAudio({ playing: false }))
      .mounted(AttachAudio, { _tag: "ready", duration: 65 })
      .expect(Locator.text("1:05"))
      .toExist()
      .click(HtmlLocator.role("button", { name: "Play voice.mp3" }))
      .expectMount(AttachAudio({ playing: true }))
      .mounted(AttachAudio, { _tag: "playing", playing: true })
      .mounted(AttachAudio, { _tag: "time", elapsed: 3 })
      .expect(Locator.text("0:03 / 1:05"))
      .toExist()
      .click(HtmlLocator.role("button", { name: "Pause voice.mp3" }))
      .expectMount(AttachAudio({ playing: false }));
  }),
);

it.effect("audio that fails to play is unavailable, and Retry loads it again", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(MarkdownAudio, props);
    s.expectMount(ObserveInView({}))
      .mounted(ObserveInView, "visible")
      .emitted(MarkdownAudioEvents.RequestedAudioSource())
      .expectMount(ObserveVisibleAnimation({}))
      .expectMount(AttachAudio({ playing: false }))
      .mounted(AttachAudio, { _tag: "error" })
      .expect(Locator.tag("audio"))
      .toBeAbsent()
      .expect(HtmlLocator.role("button", { name: "Audio unavailable. Retry voice.mp3" }))
      .toExist()
      .expect(Locator.text("Unavailable"))
      .toExist()
      .click(HtmlLocator.role("button", { name: "Retry voice.mp3" }))
      .expect(HtmlLocator.label("voice.mp3"))
      .toHaveAttribute("src", props.src)
      .expectMount(ObserveVisibleAnimation({}))
      .expectMount(AttachAudio({ playing: false }));
  }),
);

it.effect("a host audio file opens in Files from its name, and when its URL can't be minted", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(MarkdownAudio, { ...props, src: "", openable: "true" });
    s.expectMount(ObserveInView({}))
      .mounted(ObserveInView, "visible")
      .emitted(MarkdownAudioEvents.RequestedAudioSource())
      .click(HtmlLocator.role("button", { name: "Preview voice.mp3" }))
      .emitted(MarkdownAudioEvents.RequestedAudioOpen());
    const unavailable = yield* HtmlScene.make(MarkdownAudio, {
      ...props,
      src: "",
      openable: "true",
      unavailable: "true",
    });
    unavailable
      .expectMount(ObserveInView({}))
      .click(HtmlLocator.role("button", { name: "Audio unavailable. Open voice.mp3" }))
      .emitted(MarkdownAudioEvents.RequestedAudioOpen());
  }),
);

it("a replaced recording's chip gets a new URL even when the mint signs the same one (#52406)", () => {
  const url = "http://localhost:5963/assets/voice.mp3?sig=a";
  assert.strictEqual(
    audioSrc({ url, fileRevision: "r1" }),
    "http://localhost:5963/assets/voice.mp3?sig=a&file-revision=r1",
  );
  assert.notStrictEqual(
    audioSrc({ url, fileRevision: "r1" }),
    audioSrc({ url, fileRevision: "r2" }),
  );
  assert.strictEqual(
    audioSrc({ url: "http://localhost:5963/voice.mp3" }),
    "http://localhost:5963/voice.mp3",
  );
  assert.strictEqual(audioSrc({ url: null }), "");
});
