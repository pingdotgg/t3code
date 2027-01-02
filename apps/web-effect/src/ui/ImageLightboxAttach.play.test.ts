import { AuthFilesystemReadScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { AUTH_SCOPE_OPTIONS } from "@t3tools/shared/authScopeOptions";
import * as Component from "effect/ui/Component";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestGlobalEvents from "effect/ui/html/testing/TestGlobalEvents";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { PreviewComposerInbox } from "../components/preview/PreviewComposerInbox.ts";
import { I18n } from "../i18n/I18n.ts";
import * as Environments from "../services/Environments.ts";
import { makePlayApp } from "../../testkit/PlayApp.ts";
import { Button } from "./Button.ts";
import { ImageLightbox, ImageLightboxRelay, ShowLightbox } from "./ImageLightbox.ts";

const threadId = ThreadId.make("thread-host-media");
const environmentId = EnvironmentId.make("environment-host");
const Msg = UiSchema.TaggedEnum({ PressedPreview: {} });

// A host media file from a timeline, as apps/web's markdown asset image.
const Preview = Html.component({ name: "HostPreview", model: Schema.Null, message: Msg })
  .make({
    init: () => null,
    update: {
      PressedPreview: ($) =>
        $.run(
          ShowLightbox.make({
            items: [
              {
                src: "data:image/png;base64,iVBORw0KGgo=",
                name: "diagram",
                kind: "image",
                remote: false,
                fileName: "diagram.png",
                asset: {
                  environmentId,
                  resource: { _tag: "media-file", threadId, path: "/repo/diagram.png" },
                },
              },
            ],
            index: 0,
            attachTo: threadId,
          }),
        ),
    },
    view: (h) =>
      I18n(h, {
        props: {},
        view: () =>
          h.div(
            Button(h, { onPress: Msg.PressedPreview() }).children("Preview"),
            ImageLightboxRelay(h, {}),
          ),
      }),
  })
  .pipe(Component.provide(ShowLightbox.layer.pipe(Layer.provideMerge(ImageLightbox.layer))));

/** The session's grants on the host, with or without its files. */
const grants = (filesystem: boolean) =>
  Layer.effect(
    Environments.Environments,
    Effect.map(Environments.Environments, (environments) => ({
      ...environments,
      sessionGrants: () =>
        Effect.succeed({
          authenticated: true,
          scopes: AUTH_SCOPE_OPTIONS.map(({ scope }) => scope).filter(
            (scope) => filesystem || scope !== AuthFilesystemReadScope,
          ),
        }),
    })),
  );

const openWith = (filesystem: boolean) =>
  Effect.gen(function* () {
    const inbox = yield* PreviewComposerInbox;
    // The thread's composer, taking previewed files.
    yield* inbox
      .receivePreviewFiles(threadId, { target: "draft", offered: true, operate: true, ready: true })
      .pipe(Stream.runDrain, Effect.forkChild);
    const play = yield* HtmlPlay.make(Preview, {});
    yield* play.click(HtmlLocator.role("button", { name: "Preview" }));
    return play;
  }).pipe(
    Effect.provide(
      grants(filesystem).pipe(
        Layer.provideMerge(Layer.merge(makePlayApp({ url: "/" }), TestGlobalEvents.layer)),
      ),
    ),
  );

it.effect("host media offers Add to chat only while the session may read the host's files", () =>
  Effect.gen(function* () {
    const addToChat = HtmlLocator.role("button", { name: "Add to chat" });
    const readable = yield* openWith(true);
    yield* readable.expect(addToChat).toExist();
    yield* readable.expect(addToChat).toHaveAttribute("aria-disabled", false);

    const unreadable = yield* openWith(false);
    yield* unreadable.expect(addToChat).toHaveAttribute("aria-disabled", "true");
  }),
);
