import { Component, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { EnvironmentId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { Button, Dialog, inlineButtonClass } from "../../ui/index.ts";
import {
  cloudAuthSubscription,
  relayDiscoverySubscription,
  type RelayDiscoveryView,
} from "../cloud/t3ConnectCommands.ts";
import { InlineLinks } from "../settings/CoreSettingsUi.ts";
import { OpenT3ConnectAccountPage } from "./accountPages.ts";

// Port of apps/web/src/components/clerk/RemoveT3ConnectEnvironmentDialog.tsx: removing a T3
// Connect environment from this device says what happens to it on the account.

export const RemoveT3ConnectEnvironmentDialogEvents = UiSchema.TaggedEnum({
  Cancelled: {},
  Confirmed: {},
});

const RemoveT3ConnectEnvironmentDialogMessage = UiSchema.TaggedEnum({
  ReceivedSignedIn: { signedIn: Schema.Boolean },
  ReceivedDiscovery: {
    registered: Schema.Array(Schema.String),
    listed: Schema.Boolean,
  },
  RequestedClose: {},
  PressedConfirm: {},
  PressedOpenAccountPage: {},
});
type Msg = typeof RemoveT3ConnectEnvironmentDialogMessage.Type;

const AccountLink = (h: Html.H<Msg>, label: string) =>
  h.button
    .attr("type", "button")
    .class(inlineButtonClass())
    .on("click", RemoveT3ConnectEnvironmentDialogMessage.PressedOpenAccountPage())
    .children(label);

const registeredIds = (view: RelayDiscoveryView) =>
  view.environments.map((entry) => String(entry.environment.environmentId));

export const RemoveT3ConnectEnvironmentDialog = Html.component({
  name: "RemoveT3ConnectEnvironmentDialog",
  props: Schema.Struct({
    /** Null keeps the dialog closed. */
    environmentLabel: Schema.NullOr(Schema.String),
    environmentId: Schema.NullOr(EnvironmentId),
  }),
  model: Schema.Struct({
    signedIn: Schema.Boolean,
    registered: Schema.Array(Schema.String),
    listed: Schema.Boolean,
  }),
  message: RemoveT3ConnectEnvironmentDialogMessage,
  events: RemoveT3ConnectEnvironmentDialogEvents,
  reads: { i18n: I18n },
})
  .make({
    init: () => ({ signedIn: false, registered: [], listed: false }),
    subscriptions: () => [
      cloudAuthSubscription("remove-t3-connect-signed-in", (state) =>
        RemoveT3ConnectEnvironmentDialogMessage.ReceivedSignedIn({
          signedIn: state.status === "signed-in",
        }),
      ),
      relayDiscoverySubscription("remove-t3-connect-discovery", (view) =>
        RemoveT3ConnectEnvironmentDialogMessage.ReceivedDiscovery({
          registered: registeredIds(view),
          listed: view.listed,
        }),
      ),
    ],
    update: {
      ReceivedSignedIn: ($, { signedIn }) => $.evolve({ signedIn }),
      ReceivedDiscovery: ($, { registered, listed }) => $.evolve({ registered, listed }),
      RequestedClose: ($) => $.emit(RemoveT3ConnectEnvironmentDialogEvents.Cancelled()),
      PressedConfirm: ($) => $.emit(RemoveT3ConnectEnvironmentDialogEvents.Confirmed()),
      PressedOpenAccountPage: ($) =>
        $.emit(RemoveT3ConnectEnvironmentDialogEvents.Cancelled()).run(
          OpenT3ConnectAccountPage.make({ page: "t3-connect", locale: $.reads.i18n.locale }),
        ),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const { environmentLabel, environmentId } = h.props;
      // apps/web's Discovery.relayEnvironmentRegistration.
      const registration =
        environmentId !== null && model.registered.includes(environmentId)
          ? "registered"
          : model.listed
            ? "unregistered"
            : "unknown";
      const accountLink = model.signedIn
        ? AccountLink(h, m(msg("T3 Connect settings")))
        : h.span.children(m(msg("T3 Connect settings")));
      return Dialog.AlertRoot(h, {
        key: "remove-t3-connect-environment",
        props: { open: environmentLabel !== null },
        onEmit: Dialog.events(h, {
          onClose: () => RemoveT3ConnectEnvironmentDialogMessage.RequestedClose(),
        }),
        view: (dialog) =>
          Dialog.AlertContent(h, dialog, {
            children: [
              Dialog.Header(h).children(
                Dialog.Title(h, dialog).children(
                  m(
                    msg("Remove {environment} from this device?", {
                      environment: environmentLabel ?? "",
                    }),
                  ),
                ),
                Dialog.Description(h, dialog).children(
                  m(msg("This forgets its pairing, credentials, and cached threads here.")),
                ),
                Dialog.Description(h, dialog).children(
                  registration === "registered"
                    ? InlineLinks(
                        m,
                        msg(
                          "It stays on your T3 Connect account and keeps its host space. Deregister it in {settings} to free it.",
                        ),
                        { settings: accountLink },
                      )
                    : registration === "unregistered"
                      ? m(msg("It's no longer on your T3 Connect account."))
                      : InlineLinks(
                          m,
                          msg(
                            "This doesn't change your T3 Connect account. To deregister it there, use {settings}.",
                          ),
                          { settings: accountLink },
                        ),
                ),
              ),
              Dialog.Footer(h).children(
                Button(h, {
                  variant: "outline",
                  onPress: RemoveT3ConnectEnvironmentDialogMessage.RequestedClose(),
                }).children(m(msg("Cancel"))),
                Button(h, {
                  variant: "destructive",
                  onPress: RemoveT3ConnectEnvironmentDialogMessage.PressedConfirm(),
                }).children(m(msg("Remove from this device"))),
              ),
            ],
          }),
      });
    },
  })
  .pipe(Component.provide([OpenT3ConnectAccountPage.layer]));
