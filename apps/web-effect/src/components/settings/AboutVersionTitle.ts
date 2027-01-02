import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { releaseChannelOf } from "@t3tools/shared/releaseResource";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { releaseUrlOf } from "../../domain/updates/updateLogic.ts";
import * as SettingsCoreApi from "../../services/SettingsCoreApi.ts";
import { Button, Toast, Tooltip } from "../../ui/index.ts";
import { CopyButton } from "../../ui/CopyButton.ts";
import { inlineButtonClass } from "../../ui/InlineButton.ts";

// apps/web's AboutVersionTitle: a failed copy is an error toast rather than a message on the page. Components with their own `update` (the desktop and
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

// apps/web's RELEASE_CHANNEL: PR previews can't mark themselves in APP_VERSION without breaking
// the version-skew check against the server.
const releaseChannel = () =>
  import.meta.env.DEV || import.meta.env.VITE_RELEASE_CHANNEL === "dev"
    ? "dev"
    : import.meta.env.VITE_RELEASE_CHANNEL === "preview"
      ? "preview"
      : releaseChannelOf(import.meta.env.APP_VERSION || "0.0.0");

/** Dev and unversioned builds have no release, and preview releases stay drafts that 404 for users. */
const releaseLinkOf = (version: string) => {
  const channel = releaseChannel();
  return channel === "dev" ||
    channel === "preview" ||
    releaseChannelOf(version) === "preview" ||
    version === "0.0.0"
    ? null
    : releaseUrlOf(version);
};

/**
 * The row title: "Version" and the version. A released version links to its GitHub release, with
 * a copy button beside it; otherwise the version is a button that copies it.
 */
export const versionTitle = <Msg>(
  h: Html.H<Msg>,
  m: M,
  version: string,
  onCopy: Msg,
  onCopyFailed: Msg,
) => {
  const releaseUrl = releaseLinkOf(version);
  const viewRelease = m(msg("View release on GitHub"));
  return h.span.class("inline-flex flex-wrap items-baseline gap-x-2").children(
    h.span.children(m(msg("Version"))),
    h.code.class("inline-flex items-center gap-2 text-2xs font-medium").children(
      releaseUrl === null
        ? Tooltip.Trigger(h, {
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
          })
        : [
            Tooltip.Trigger(h, {
              key: "view-release",
              label: viewRelease,
              render: (trigger) =>
                trigger(
                  h.a
                    .attr("href", releaseUrl)
                    .attr("target", "_blank")
                    .attr("rel", "noreferrer noopener")
                    .attr("aria-label", `${version}, ${viewRelease}`)
                    .class(`${inlineButtonClass({ tone: "muted" })} font-mono`),
                ).children(version),
            }),
            h.span.class("-mt-1 inline-flex").children(
              CopyButton(h, {
                key: "copy-version",
                text: version,
                label: m(msg`Copy version ${{ version }}`),
                tooltip: m(msg("Copy version")),
                size: "icon-micro",
                iconOnly: true,
                onFailed: () => onCopyFailed,
              }),
            ),
          ],
    ),
  );
};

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
        AboutVersionTitleMessage.CompletedCopy({ failure: "failed" }),
      ),
  })
  .pipe(Component.provide(CopyVersion.layer));
