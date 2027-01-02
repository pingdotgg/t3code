import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Component from "effect/ui/Component";
import * as Html from "effect/ui/html/Html";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { ThreadView, ThreadViewProps } from "../src/components/ThreadView.ts";
import { I18n } from "../src/i18n/I18n.ts";
import { Confirmations, ConfirmationsRelay } from "../src/ui/Confirmations.ts";
import { ImageLightbox, ImageLightboxRelay } from "../src/ui/ImageLightbox.ts";
import { Toast } from "../src/ui/index.ts";
import { makePlayApp, type PlayAppOptions, PRIMARY_ENVIRONMENT_ID } from "./PlayApp.ts";

/**
 * A thread view under the owners App puts above it (language, toasts, the image lightbox and the
 * confirmation relay), for a story that drives the props App passes it, such as an open terminal.
 */
export const HostedThreadView = Html.component({
  name: "HostedThreadView",
  props: ThreadViewProps,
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
                view: () => ThreadView(h, { props: h.props }),
              }),
              ImageLightboxRelay(h, {}),
              ConfirmationsRelay(h, {}),
            ],
          }),
      }),
  })
  .pipe(Component.provide([Confirmations.layer]));

/** thread-1 in proj-1 on the page's own server, as App passes it. */
export const threadViewProps = {
  threadId: ThreadId.make("thread-1"),
  environmentId: PRIMARY_ENVIRONMENT_ID,
  projectTitle: "codething-mvp",
  cwd: "/workspace/codething-mvp",
  modelOptions: [],
  diffPanelOpen: false,
  terminalOpen: false,
  theme: "dark",
} as const;

/** The app's real services over fake servers, with the image lightbox App provides. */
export const threadApp = (options: PlayAppOptions = {}) =>
  Layer.merge(makePlayApp(options), ImageLightbox.layer);
