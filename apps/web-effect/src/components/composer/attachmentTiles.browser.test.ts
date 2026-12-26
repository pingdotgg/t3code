import * as Component from "effect/ui/Component";
import * as Html from "effect/ui/html/Html";
import * as BrowserHost from "effect/ui/html/BrowserHost";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { expect, vi } from "vite-plus/test";
import { cdp } from "vite-plus/test/browser";

import { I18n } from "../../i18n/I18n.ts";
import { makeBrowserApp } from "../../../testkit/PlayApp.ts";
import { pngFile } from "../../../testkit/ComposerHost.ts";
import { LOCAL_ENVIRONMENT_ID } from "../../../testkit/fixtures/ViewModels.ts";
import { Confirmations } from "../../ui/Confirmations.ts";
import { ImageLightbox } from "../../ui/ImageLightbox.ts";
import { Toast } from "../../ui/index.ts";
import { Composer, ComposerProps } from "../Composer.ts";

const HostedComposer = Html.component({
  name: "HostedComposer",
  props: ComposerProps,
  model: Schema.Null,
  message: Schema.Never,
})
  .make({
    init: () => null,
    update: ($) => $.model,
    view: (h) =>
      I18n(h, {
        props: {},
        view: () =>
          Toast.Provider(h, {
            children: [
              Toast.ScopedOwner(h, {
                props: { scope: null },
                view: () => Composer(h, { props: h.props }),
              }),
            ],
          }),
      }),
  })
  .pipe(Component.provide([Confirmations.layer, ImageLightbox.layer]));

const draftProps = {
  environmentId: LOCAL_ENVIRONMENT_ID,
  cwd: "/workspace/codething-mvp",
  isRunning: false,
  isSending: false,
  provider: ProviderInstanceId.make("codex"),
  model: "gpt-5",
  interactionMode: "default" as const,
  modelOptions: [],
};

const touchScreen = Effect.acquireRelease(
  Effect.promise(() =>
    cdp().send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 }),
  ),
  () => Effect.promise(() => cdp().send("Emulation.setTouchEmulationEnabled", { enabled: false })),
);

/** The label of the button a tap at the middle of the labelled button reaches. */
const buttonAtCenterOf = (label: string) => {
  const box = document.querySelector(`[aria-label="${label}"]`)?.getBoundingClientRect();
  if (box === undefined) return null;
  return document
    .elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
    ?.closest("button")
    ?.getAttribute("aria-label");
};

it.effect(
  "tapping the middle of an attached picture on a touch screen opens it, as apps/web (#65358)",
  () =>
    Effect.gen(function* () {
      yield* touchScreen;
      const container = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement("div"))),
        (container) => Effect.sync(() => container.remove()),
      );
      yield* Layer.build(BrowserHost.mount(HostedComposer, draftProps, container));
      const surface = () => container.querySelector('[data-chat-composer-surface="true"]');
      yield* Effect.promise(() => vi.waitFor(() => expect(surface()).not.toBeNull()));
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(pngFile("shot.png"));
      surface()?.dispatchEvent(
        new DragEvent("drop", { dataTransfer, bubbles: true, cancelable: true }),
      );
      yield* Effect.promise(() =>
        vi.waitFor(() => expect(buttonAtCenterOf("Remove shot.png")).not.toBeNull()),
      );
      assert.strictEqual(buttonAtCenterOf("Preview shot.png"), "Preview shot.png");
      assert.strictEqual(buttonAtCenterOf("Remove shot.png"), "Remove shot.png");
    }).pipe(Effect.scoped, Effect.provide(makeBrowserApp({ url: "/new" }))),
);
