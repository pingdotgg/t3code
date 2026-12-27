import * as UiSchema from "effect/ui/UiSchema";
import * as BrowserHost from "effect/ui/html/BrowserHost";
import * as Html from "effect/ui/html/Html";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { vi } from "vite-plus/test";
import { cdp, page } from "vite-plus/test/browser";

import { I18n } from "../../i18n/I18n.ts";
import { MediaVideoPlayer } from "./MediaVideoPlayer.ts";

const HideMessage = UiSchema.TaggedEnum({ PressedHide: {} });

const HidingHost = Html.component({
  name: "MediaVideoPlayerHidingHost",
  props: Schema.Struct({ src: Schema.String }),
  model: Schema.Boolean,
  message: HideMessage,
}).make({
  init: () => true,
  update: { PressedHide: () => false },
  view: (h, shown) =>
    I18n(h, {
      props: {},
      view: () =>
        h.div.children(
          h.button.attr("type", "button").on("click", HideMessage.PressedHide()).children("Hide"),
          shown &&
            MediaVideoPlayer(h, {
              props: { src: h.props.src, label: "clip", preload: "metadata" },
            }),
        ),
    }),
});

it.live("cancels the metadata request when the player closes, as apps/web (#54191)", () =>
  Effect.gen(function* () {
    const session = cdp();
    const paused = vi.fn<(event: { networkId?: string }) => void>();
    const failed = vi.fn();
    yield* Effect.acquireRelease(
      Effect.promise(async () => {
        session.on("Fetch.requestPaused", paused);
        session.on("Network.loadingFailed", failed);
        await session.send("Network.enable");
        await session.send("Fetch.enable", { patterns: [{ urlPattern: "*/pending-video.mp4" }] });
      }),
      () =>
        Effect.promise(async () => {
          session.off("Fetch.requestPaused", paused);
          session.off("Network.loadingFailed", failed);
          await session.send("Fetch.disable");
          await session.send("Network.disable");
        }),
    );
    const container = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement("div"))),
      (container) => Effect.sync(() => container.remove()),
    );
    yield* Layer.build(
      BrowserHost.mount(HidingHost, { src: `${location.origin}/pending-video.mp4` }, container),
    );
    yield* Effect.promise(() =>
      vi.waitFor(() => expect(paused).toHaveBeenCalledTimes(1), { timeout: 20_000 }),
    );
    const requestId = paused.mock.calls[0]?.[0].networkId;
    expect(requestId).toBeDefined();
    yield* Effect.promise(() => page.getByRole("button", { name: "Hide" }).click());
    yield* Effect.promise(() =>
      vi.waitFor(
        () =>
          expect(failed).toHaveBeenCalledWith(
            expect.objectContaining({ requestId, canceled: true }),
          ),
        { timeout: 20_000 },
      ),
    );
    expect(container.querySelector("video")).toBeNull();
  }),
);

it.live("pauses a picture-in-picture video only once nothing shows it, as apps/web (#66595)", () =>
  Effect.gen(function* () {
    const container = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement("div"))),
      (container) => Effect.sync(() => container.remove()),
    );
    yield* Layer.build(BrowserHost.mount(HidingHost, { src: "/clip.mp4" }, container));
    const video = yield* Effect.promise(() =>
      vi.waitFor(() => {
        const video = container.querySelector("video");
        expect(video).not.toBeNull();
        return video as HTMLVideoElement;
      }),
    );
    yield* Effect.acquireRelease(
      Effect.sync(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })),
      () => Effect.sync(() => vi.useRealTimers()),
    );
    const pause = vi.spyOn(video, "pause");
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    const shown = vi.spyOn(document, "pictureInPictureElement", "get").mockReturnValue(video);
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        shown.mockRestore();
        hidden.mockRestore();
        pause.mockRestore();
      }),
    );
    document.dispatchEvent(new Event("visibilitychange"));
    expect(pause).not.toHaveBeenCalled();

    // "Back to tab": Chromium sends the leave event while the tab still counts as hidden.
    shown.mockReturnValue(null);
    video.dispatchEvent(new Event("leavepictureinpicture"));
    hidden.mockReturnValue(false);
    vi.runAllTimers();
    expect(pause).not.toHaveBeenCalled();

    hidden.mockReturnValue(true);
    video.dispatchEvent(new Event("leavepictureinpicture"));
    vi.runAllTimers();
    expect(pause).toHaveBeenCalledOnce();
  }),
);
