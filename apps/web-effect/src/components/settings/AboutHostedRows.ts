import * as Component from "effect/ui/Component";
import * as Command from "effect/ui/Command";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { Button, Settings, Toast } from "../../ui/index.ts";
import {
  CopyVersion,
  CopyVersionFailure,
  copyVersionFailedToast,
  versionTitle,
} from "./AboutVersionTitle.ts";
import { settingTitle } from "./CoreSettingsSearch.ts";
import { HostedAppChannel } from "../../lib/hostedApp.ts";
import { SettingsSelect } from "./DataSelect.ts";

// apps/web's AboutVersionSection on the hosted app (app.t3.codes): a hosted build has no updater,
// so the version row's button stays disabled, and the track row moves the browser to the other
// release channel's build.

/** apps/web's buildHostedChannelSelectionUrl: the hosted app's channel switch endpoint. */
export function hostedChannelSelectionUrl(channel: HostedAppChannel): string {
  const configured: string | undefined = import.meta.env.VITE_HOSTED_APP_URL;
  const base = configured?.trim() || DEFAULT_HOSTED_APP_URL;
  const url = new URL("/__t3code/channel", base);
  url.searchParams.set("channel", channel);
  return url.toString();
}

const CHANNEL_LABELS = { latest: msg("Latest"), nightly: msg("Nightly") } as const;

export class SwitchHostedChannel extends Command.Service<SwitchHostedChannel>()(
  "settings/SwitchHostedChannel",
  { args: { url: Schema.String } },
) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ url }) => Effect.sync(() => window.location.assign(url))),
  );
}

export const AboutHostedRowsMessage = UiSchema.TaggedEnum({
  PickedChannel: { channel: HostedAppChannel },
  PressedCopyVersion: {},
  CompletedCopyVersion: { failure: CopyVersionFailure },
});

export const AboutHostedRows = Html.component({
  name: "AboutHostedRows",
  props: Schema.Struct({ version: Schema.String, channel: HostedAppChannel }),
  model: Schema.Struct({}),
  message: AboutHostedRowsMessage,
  reads: { i18n: I18n },
})
  .make({
    init: () => ({}),
    update: {
      PickedChannel: ($, { channel }) =>
        channel === $.props.channel
          ? $.model
          : $.run(SwitchHostedChannel.make({ url: hostedChannelSelectionUrl(channel) })),
      PressedCopyVersion: ($) =>
        $.run(
          CopyVersion.make({ version: $.props.version }).pipe(
            Command.map((failure) => AboutHostedRowsMessage.CompletedCopyVersion({ failure })),
          ),
        ),
      CompletedCopyVersion: ($, { failure }) =>
        failure === null
          ? $.model
          : $.send(Toast.Owner, copyVersionFailedToast(messagesFor($.reads.i18n.locale), failure)),
    },
    view: (h) => {
      const m = messagesFor(h.reads.i18n.locale);
      return h.div.class("contents").children(
        Settings.Row(h, {
          id: "app-version",
          title: versionTitle(
            h,
            m,
            h.props.version,
            AboutHostedRowsMessage.PressedCopyVersion(),
            AboutHostedRowsMessage.CompletedCopyVersion({ failure: "failed" }),
          ),
          description: m(msg("Current version of the application.")),
          control: Button(h, { size: "sm", variant: "outline", disabled: true }).children(
            m(msg("Check for Updates")),
          ),
        }),
        Settings.Row(h, {
          id: "update-track",
          title: settingTitle("update-track", m),
          description: m(msg("Switches the hosted app release channel.")),
          control: SettingsSelect(h, {
            key: "hosted-update-track",
            label: m(msg("Update track")),
            value: h.props.channel,
            options: HostedAppChannel.literals.map((channel) => ({
              value: channel,
              label: m(CHANNEL_LABELS[channel]),
            })),
            onChange: (channel) => AboutHostedRowsMessage.PickedChannel({ channel }),
            width: "w-full sm:w-40",
          }),
        }),
      );
    },
  })
  .pipe(Component.provide(SwitchHostedChannel.layer), Component.provide(CopyVersion.layer));
