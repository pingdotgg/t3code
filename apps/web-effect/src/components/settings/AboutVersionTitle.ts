import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as SettingsCoreApi from "../../services/SettingsCoreApi.ts";
import { Button, Toast, Tooltip } from "../../ui/index.ts";

// apps/web's AboutVersionTitle: the version copies with no feedback, and a failed copy is an error
// toast rather than a message on the page. Components with their own `update` (the desktop and
// hosted rows) draw `versionTitle` and run `CopyVersion`; the plain row mounts the component.

export const CopyVersionFailure = Schema.NullOr(Schema.Literals(["unavailable", "failed"]));
export type CopyVersionFailure = typeof CopyVersionFailure.Type;

/** Copies the version; null when it copied, otherwise why it didn't. */
export class CopyVersion extends Command.Service<CopyVersion>()("settings/CopyVersion", {
  args: { version: Schema.String },
  success: CopyVersionFailure,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsCoreApi.SettingsCoreApi;
      return ({ version }) =>
        typeof navigator === "undefined" || navigator.clipboard?.writeText === undefined
          ? Effect.succeed<CopyVersionFailure>("unavailable")
          : api.copyText(version).pipe(
              Effect.match({
                onSuccess: (): CopyVersionFailure => null,
                onFailure: (): CopyVersionFailure => "failed",
              }),
            );
    }),
  );
}

/** apps/web's "Could not copy version" toast. */
export const copyVersionFailedToast = (m: M, failure: "unavailable" | "failed") =>
  Toast.add({
    id: "copy-version",
    variant: "error",
    title: m(msg("Could not copy version")),
    description:
      failure === "unavailable"
        ? m(msg("Clipboard API is unavailable while copying version."))
        : m(msg("Failed to copy version to the clipboard.")),
  });

/** The row title: "Version" and the version as a button that copies it. */
export const versionTitle = <Msg>(h: Html.H<Msg>, m: M, version: string, onCopy: Msg) =>
  h.span.class("inline-flex items-baseline gap-2").children(
    h.span.children(m(msg("Version"))),
    h.code.class("text-2xs font-medium").children(
      Tooltip.Trigger(h, {
        key: "copy-version",
        label: m(msg("Copy version")),
        render: (trigger) =>
          Button(h, {
            element: trigger(h.button),
            variant: "link",
            size: "micro",
            padding: "none",
            onPress: onCopy,
          })
            .attr("aria-label", m(msg`Copy version ${{ version }}`))
            .class("font-mono text-muted-foreground hover:text-foreground")
            .children(version),
      }),
    ),
  );

export const AboutVersionTitleMessage = UiSchema.TaggedEnum({
  PressedCopy: {},
  CompletedCopy: { failure: CopyVersionFailure },
});

export const AboutVersionTitle = Html.component({
  name: "AboutVersionTitle",
  props: Schema.Struct({ version: Schema.String }),
  model: Schema.Struct({}),
  message: AboutVersionTitleMessage,
  reads: { i18n: I18n },
})
  .make({
    init: () => ({}),
    update: {
      PressedCopy: ($) =>
        $.run(
          CopyVersion.make({ version: $.props.version }).pipe(
            Command.map((failure) => AboutVersionTitleMessage.CompletedCopy({ failure })),
          ),
        ),
      CompletedCopy: ($, { failure }) =>
        failure === null
          ? $.model
          : $.send(Toast.Owner, copyVersionFailedToast(messagesFor($.reads.i18n.locale), failure)),
    },
    view: (h) =>
      versionTitle(
        h,
        messagesFor(h.reads.i18n.locale),
        h.props.version,
        AboutVersionTitleMessage.PressedCopy(),
      ),
  })
  .pipe(Component.provide(CopyVersion.layer));
