import { AssetAttachmentNotFoundError } from "@t3tools/contracts/assets";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as Locator from "effect/ui/testing/Locator";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { AppNoDeps } from "../src/components/App.ts";
import { AppRoute } from "../src/routes.ts";
import { thread } from "../testkit/FakeServer.ts";
import * as Turns from "../testkit/fixtures/Turns.ts";
import type { PlayAppOptions } from "../testkit/PlayApp.ts";
import { threadApp } from "../testkit/ThreadHost.ts";

const THREAD = "thread-1";
/** The PNG signature: enough for an image to read as one. */
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const button = (name: string) => HtmlLocator.role("button", { name });

/** Thread-1 holding `message`, whose attachments the server holds as `held`. */
const appWith = (
  message: typeof Turns.attachmentMessage,
  held: Readonly<Record<string, Uint8Array<ArrayBuffer>>> = {},
  answers: NonNullable<PlayAppOptions["primary"]>["answers"] = {},
  storage?: PlayAppOptions["storage"],
) => {
  const { thread: _thread, ...projection } = message;
  return threadApp({
    url: `/local/${THREAD}`,
    ...(storage === undefined ? {} : { storage }),
    primary: {
      shell: { threads: [thread({ id: THREAD, projectId: "proj-1", title: "Timeline thread" })] },
      threads: { timelines: { [THREAD]: { projection } } },
      attachments: { held },
      answers,
    },
  });
};

it.effect(
  "a sent message's images open in a gallery that turns by buttons and arrows, its name and Close in one row above [#54707]",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(button("Preview b.png"));
      yield* play.expect(Locator.text("b.png (2/2)", { exact: false })).toExist();
      const header = Locator.attr("data-lightbox-header", "");
      yield* play
        .expect(Locator.inside(header, Locator.text("b.png (2/2)", { exact: false })))
        .toExist();
      yield* play.expect(Locator.inside(header, button("Close image preview"))).toExist();

      // The image the server could not hand out is unavailable; a shown image takes the arrows
      // itself, so the gallery turns by them only from media like this.
      yield* play.click(button("Previous media"));
      yield* play.expect(Locator.text("a.png (1/2)", { exact: false })).toExist();
      yield* play
        .expect(
          Locator.text("Image unavailable. The file may have been moved or deleted.", {
            exact: false,
          }),
        )
        .toExist();
      yield* play.keydown(HtmlLocator.role("dialog"), "ArrowRight");
      yield* play.expect(Locator.text("b.png (2/2)", { exact: false })).toExist();
      yield* play.click(button("Close image preview"));
      yield* play.expect(HtmlLocator.role("dialog")).toBeAbsent();
    }).pipe(
      Effect.provide(
        appWith(
          Turns.attachmentMessage,
          { b: PNG_BYTES },
          {
            [WS_METHODS.assetsCreateUrl]: ({ resource }) =>
              resource._tag === "attachment" && resource.attachmentId === "a"
                ? Effect.fail(new AssetAttachmentNotFoundError({ resource }))
                : {
                    relativeUrl: `/api/assets/token/${resource._tag === "attachment" ? resource.attachmentId : "asset"}`,
                    expiresAt: Number.MAX_SAFE_INTEGER,
                  },
          },
        ),
      ),
    ),
);

it.effect("a sent Snap Shot shows its app and window, and its accessibility data", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.text("Finder", { exact: false })).toExist();
    yield* play.expect(Locator.text("Downloads", { exact: false })).toExist();
    yield* play.click(button("View accessibility data"));
    yield* play.expect(Locator.text("Downloads folder, 3 items", { exact: false })).toExist();
    yield* play.expect(button("Copy snapshot")).toExist();
  }).pipe(Effect.provide(appWith(Turns.snapShotMessage))),
);

it.effect("files sent with words sit above the bubble as cards, folded past four", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(button("Preview a.pdf")).toExist();
    yield* play.expect(button("Preview c.pdf")).toExist();
    yield* play.expect(button("Preview d.pdf")).toBeAbsent();
    yield* play.click(button("Show 2 more"));
    yield* play.expect(button("Preview e.pdf")).toExist();
    yield* play.expect(button("Show less")).toExist();
  }).pipe(Effect.provide(appWith(Turns.filesWithWordsMessage))),
);

it.effect(
  "a message's only video fits its own shape, kept from an earlier visit, not a 4:3 frame [#62205]",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const clip = Locator.and(Locator.tag("video"), Locator.attr("aria-label", "clip.mp4"));
      yield* play.expect(clip).toExist();
      // A 1920x200 strip scales to 320 wide; a 4:3 frame would show it as a sliver.
      yield* play.expect(clip).toHaveAttribute("style", /width:\s*320px/);
      yield* play.expect(clip).toHaveAttribute("style", /aspect-ratio:\s*320 \/ 33\.3/);
    }).pipe(
      Effect.provide(
        appWith(
          Turns.loneVideoMessage,
          { clip: new Uint8Array(8) },
          {},
          {
            local: {
              "t3code.messageVideoSizes": JSON.stringify([
                { id: "clip", width: 1920, height: 200 },
              ]),
            },
          },
        ),
      ),
    ),
);
