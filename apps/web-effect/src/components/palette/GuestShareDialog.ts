import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { GuestShareId } from "@t3tools/contracts/baseSchemas";
import { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import { Copy } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as SidebarApi from "../../services/SidebarApi.ts";
import { Button, Dialog, Input, LucideIcon, Spinner } from "../../ui/index.ts";
import { makeInEnvironment } from "./paletteEnvironment.ts";

export const GuestShareDialogProps = Schema.Struct({ thread: ScopedThreadRef });

const GuestShareDialogModel = Schema.Struct({
  /** The link this dialog made, which Stop sharing ends. */
  shareId: Schema.NullOr(GuestShareId),
  url: Schema.NullOr(Schema.String),
  expiresAt: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
  creating: Schema.Boolean,
});

const GuestShareDialogMessage = UiSchema.TaggedEnum({
  PressedCreate: {},
  PressedCopy: {},
  PressedStop: {},
  RequestedCloseDialog: {},
  SucceededCreate: { shareId: GuestShareId, url: Schema.String, expiresAt: Schema.String },
  FailedCreate: { message: Schema.String },
  FailedCopy: { message: Schema.String },
});

export const GuestShareDialogEvents = UiSchema.TaggedEnum({ RequestedClose: {} });

/** The thread's own environment mints the link, as only it serves the thread to guests. */
class CreateGuestShare extends Command.Service<CreateGuestShare>()("palette/CreateGuestShare", {
  args: { thread: ScopedThreadRef },
  success: GuestShareDialogMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      makeInEnvironment,
      (inEnvironment) =>
        ({ thread }) =>
          inEnvironment(
            thread.environmentId,
            Effect.flatMap(SidebarApi.SidebarApi, (api) => api.createGuestShare(thread.threadId)),
          ).pipe(
            Effect.match({
              onSuccess: (link) =>
                GuestShareDialogMessage.SucceededCreate({
                  shareId: link.shareId,
                  url: link.url,
                  expiresAt: link.expiresAt,
                }),
              onFailure: (error) =>
                GuestShareDialogMessage.FailedCreate({
                  message: SidebarApi.sidebarErrorText(error),
                }),
            }),
          ),
    ),
  );
}

class CopyGuestLink extends Command.Service<CopyGuestLink>()("palette/CopyGuestLink", {
  args: { url: Schema.String },
  success: Schema.Union([GuestShareDialogMessage, Component.Noop]),
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      SidebarApi.SidebarApi,
      (api) =>
        ({ url }) =>
          api.copyText(url).pipe(
            Effect.match({
              onSuccess: () => Component.noop,
              onFailure: (error) =>
                GuestShareDialogMessage.FailedCopy({ message: SidebarApi.sidebarErrorText(error) }),
            }),
          ),
    ),
  );
}

class StopGuestShare extends Command.Service<StopGuestShare>()("palette/StopGuestShare", {
  args: { thread: ScopedThreadRef, shareId: GuestShareId },
  success: Schema.Union([GuestShareDialogMessage, Component.Noop]),
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      makeInEnvironment,
      (inEnvironment) =>
        ({ thread, shareId }) =>
          inEnvironment(
            thread.environmentId,
            Effect.flatMap(SidebarApi.SidebarApi, (api) =>
              api.closeGuestShare(thread.threadId, shareId),
            ),
          ).pipe(
            Effect.match({
              onSuccess: () => Component.noop,
              onFailure: (error) =>
                GuestShareDialogMessage.FailedCreate({
                  message: SidebarApi.sidebarErrorText(error),
                }),
            }),
          ),
    ),
  );
}

const GuestShareDialogDef = Html.component({
  name: "GuestShareDialog",
  props: GuestShareDialogProps,
  model: GuestShareDialogModel,
  message: GuestShareDialogMessage,
  events: GuestShareDialogEvents,
  reads: { i18n: I18n },
});

/** apps/web's GuestShareDialog, opened from the palette's "Share with guest". */
export const GuestShareDialogNoDeps = GuestShareDialogDef.make({
  init: () => ({ shareId: null, url: null, expiresAt: null, error: null, creating: false }),
  update: {
    PressedCreate: ($) =>
      $.model.creating || $.model.url !== null
        ? $.model
        : $.evolve({ creating: true, error: null }).run(
            CreateGuestShare.make({ thread: $.props.thread }),
          ),
    SucceededCreate: ($, { shareId, url, expiresAt }) =>
      $.evolve({ shareId, url, expiresAt, creating: false }),
    FailedCreate: ($, { message }) =>
      $.evolve({ error: messagesFor($.reads.i18n.locale)(message), creating: false }),
    FailedCopy: ($, { message }) => $.evolve({ error: messagesFor($.reads.i18n.locale)(message) }),
    PressedCopy: ($) =>
      $.model.url === null ? $.model : $.run(CopyGuestLink.make({ url: $.model.url })),
    PressedStop: ($) =>
      $.model.shareId === null
        ? $.model
        : $.run(StopGuestShare.make({ thread: $.props.thread, shareId: $.model.shareId })).emit(
            GuestShareDialogEvents.RequestedClose(),
          ),
    RequestedCloseDialog: ($) => $.emit(GuestShareDialogEvents.RequestedClose()),
  },
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n.locale);
    return Dialog.Root(h, {
      props: { open: true },
      onEmit: Dialog.events(h, { onClose: () => GuestShareDialogMessage.RequestedCloseDialog() }),
      view: (dialog) =>
        Dialog.Content(h, dialog, {
          size: "sm",
          resolve: m,
          children: [
            Dialog.Header(h).children(
              Dialog.Title(h, dialog).children(m(msg("Share with guest"))),
              Dialog.Description(h, dialog).children(
                m(
                  msg(
                    "The guest sees the thread as you do, including command output and the agent's reasoning. Each message they send waits for you.",
                  ),
                ),
              ),
            ),
            Dialog.Panel(h).children(
              model.url === null
                ? model.creating
                  ? h.div
                      .class("flex items-center gap-2 text-sm text-muted-foreground")
                      .children(Spinner(h, { size: 14 }), m(msg("Creating...")))
                  : h.p
                      .class("text-sm text-muted-foreground")
                      .children(m(msg("The link works once and expires in 24 hours.")))
                : [
                    Input(h, { value: model.url, size: "sm" })
                      .attr("readonly", "")
                      .attr("aria-label", m(msg("Guest link")))
                      .attr("data-broadcast-field", ""),
                    model.expiresAt !== null &&
                      h.p
                        .class("text-xs text-muted-foreground")
                        .children(
                          m(msg`Expires ${{ time: new Date(model.expiresAt).toLocaleString() }}`),
                        ),
                  ],
              model.error !== null &&
                h.p.attr("role", "alert").class("text-sm text-error").children(model.error),
            ),
            Dialog.Footer(h).children(
              model.url !== null &&
                Button(h, {
                  variant: "destructive-outline",
                  size: "sm",
                  onPress: GuestShareDialogMessage.PressedStop(),
                }).children(m(msg("Stop sharing"))),
              Button(h, {
                variant: "outline",
                size: "sm",
                onPress: GuestShareDialogMessage.RequestedCloseDialog(),
              }).children(m(msg("Close"))),
              model.url !== null
                ? Button(h, {
                    size: "sm",
                    onPress: GuestShareDialogMessage.PressedCopy(),
                  }).children(LucideIcon(h, Copy, { size: 12 }), m(msg("Copy link")))
                : Button(h, {
                    size: "sm",
                    disabled: model.creating,
                    onPress: GuestShareDialogMessage.PressedCreate(),
                  }).children(m(msg("Create link"))),
            ),
          ],
        }),
    });
  },
});

export const GuestShareDialog = GuestShareDialogNoDeps.pipe(
  Component.provide(CreateGuestShare.layer),
  Component.provide(CopyGuestLink.layer),
  Component.provide(StopGuestShare.layer),
);
