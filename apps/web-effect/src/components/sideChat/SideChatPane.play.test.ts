import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { projectThreadSnapshot } from "../../domain/thread/timeline.ts";
import { fileMessage, threadId } from "../../domain/thread/timeline.test-fixtures.ts";
import * as LayersFixtures from "../../services/layers.test-fixtures.ts";
import { memoryEnvironmentId } from "../../services/T3Server.test-fixtures.ts";
import * as ThreadApiFixtures from "../../services/ThreadApi.test-fixtures.ts";
import { Confirmations } from "../../ui/Confirmations.ts";
import { ImageLightbox } from "../../ui/ImageLightbox.ts";
import { Toast } from "../../ui/index.ts";
import { I18n } from "../../i18n/I18n.ts";
import { SideChatPane } from "./SideChatPane.ts";

// Names the attachment the pane last asked the right panel to open.
const Hosted = Html.component({
  name: "HostedSideChatPane",
  props: Schema.Struct({}),
  model: Schema.String,
  message: Schema.String,
}).make({
  init: () => "",
  update: ($, opened) => opened,
  view: (h, opened) =>
    I18n(h, {
      props: {},
      view: () =>
        Toast.Provider(h, {
          children: [
            h.p.children(`opened:${opened}`),
            Toast.ScopedOwner(h, {
              props: { scope: null },
              view: () =>
                SideChatPane(h, {
                  props: {
                    threadId,
                    environmentId: memoryEnvironmentId,
                    cwd: "/repo",
                    theme: "dark",
                  },
                  onEmit: (event) =>
                    event._tag === "RequestedOpenAttachment" ? event.attachment.name : undefined,
                }),
            }),
          ],
        }),
    }),
});

it.effect("a sent file pressed in a side chat opens in the right panel", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Hosted, {});
    const file = HtmlLocator.role("button", { name: "Preview notes.pdf" });
    yield* play.expect(file).toExist();
    yield* play.click(file);
    yield* play.expect(Locator.text("opened:notes.pdf")).toExist();
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        { url: "/" },
        Layer.mergeAll(
          Confirmations.layer,
          ImageLightbox.layer,
          ThreadApiFixtures.makeMemory({
            snapshots: { [threadId]: projectThreadSnapshot(fileMessage) },
          }),
        ),
      ),
    ),
  ),
);
