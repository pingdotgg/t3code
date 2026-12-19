import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as ThreadApiFixtures from "../../services/ThreadApi.test-fixtures.ts";
import { Root as DialogRoot } from "../../ui/Dialog.ts";
import * as Toast from "../../ui/Toast.ts";
import { HtmlRenderEvent, MountHtmlRender } from "./frames.ts";
import {
  HtmlRenderFrame,
  HtmlRenderFrameEvents,
  HtmlRenderFrameMessage,
  MintPageUrl,
} from "./HtmlRenderFrame.ts";

const props = {
  src: "",
  attachmentId: "render-1",
  title: "Sales report",
  height: 320,
  theme: "dark",
} as const;

const inline = MountHtmlRender({ ...props, locale: "en" });
const expanded = MountHtmlRender({
  ...props,
  locale: "en",
  src: "/page",
  containScroll: false,
  fullscreen: true,
});
const button = (name: string) => HtmlLocator.role("button", { name });

it.effect("an Escape the full-screen page leaves alone closes the viewer", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(HtmlRenderFrame, props);
    s.expectMount(inline)
      .click(button("Open full screen"))
      .resolve(MintPageUrl, HtmlRenderFrameMessage.SucceededOpenFullScreen({ src: "/page" }))
      .emitted(HtmlRenderFrameEvents.ChangedFullscreen({ fullscreen: true }))
      .expectMount(expanded)
      .mounted(expanded, HtmlRenderEvent.PressedUnhandledEscape())
      .emitted(HtmlRenderFrameEvents.ChangedFullscreen({ fullscreen: false }));
  }).pipe(Effect.provide(ThreadApiFixtures.layerMemory)),
);

it.effect("opens full screen on a fresh page URL and zooms between 50% and 200%", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(HtmlRenderFrame, props);
    s.expectMount(inline)
      .click(button("Open full screen"))
      .expectExact(MintPageUrl.make({ src: "", attachmentId: "render-1", title: "Sales report" }))
      .resolve(MintPageUrl, HtmlRenderFrameMessage.SucceededOpenFullScreen({ src: "/page" }))
      .emitted(HtmlRenderFrameEvents.ChangedFullscreen({ fullscreen: true }))
      .expectMount(expanded)
      .click(button("Zoom out"))
      .click(button("Zoom out"))
      .expect(Locator.text("50%"))
      .toExist()
      .expect(button("Zoom out"))
      .toBeDisabled()
      .click(button("Reset zoom"))
      .click(button("Zoom in"))
      .click(button("Zoom in"))
      .click(button("Zoom in"))
      .click(button("Zoom in"))
      .expect(Locator.text("200%"))
      .toExist()
      .expect(button("Zoom in"))
      .toBeDisabled()
      .childEmit(DialogRoot, "full-screen", { _tag: "RequestedClose", reason: "close-press" })
      .emitted(HtmlRenderFrameEvents.ChangedFullscreen({ fullscreen: false }));
  }).pipe(Effect.provide(ThreadApiFixtures.layerMemory)),
);

it.effect("says the page is unavailable when its URL cannot be minted", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(HtmlRenderFrame, props);
    s.expectMount(inline)
      .click(button("Open full screen"))
      .resolve(MintPageUrl, HtmlRenderFrameMessage.FailedOpenFullScreen())
      .sent(
        Toast.Owner,
        Toast.add({
          id: "html-render-unavailable:render-1",
          variant: "error",
          title: "Page unavailable",
          description: "Reconnect to the environment and try again.",
        }),
      );
  }).pipe(Effect.provide(ThreadApiFixtures.layerMemory)),
);
