import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { msg } from "gt-i18n";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as SettingsCoreApi from "../../services/SettingsCoreApi.ts";
import { UnavailableGroup } from "./AgentsSettingsUi.ts";
import { SettingsSectionProps } from "./SettingsSectionProps.ts";
import { Settings, Switch } from "../../ui/index.ts";
import { DesktopWindow } from "../../lib/desktop.ts";
import { SnapShotDesktopSettings } from "../desktop/snapshot/SnapShotDesktopSettings.ts";

const SnapShotSettingsMessage = UiSchema.TaggedEnum({
  ReceivedEnabled: { enabled: Schema.Boolean },
});

// Capture runs through the desktop app's native bridge; elsewhere the page shows apps/web's
// bridgeless state: the enable row, disabled, under the unavailable notice.
export const SnapShotSettings = Html.component({
  name: "SnapShotSettings",
  props: SettingsSectionProps,
  model: Schema.Struct({ enabled: Schema.Boolean }),
  message: SnapShotSettingsMessage,
  reads: { i18n: I18n, desktop: DesktopWindow },
}).make({
  init: () => ({ enabled: false }),
  update: {
    ReceivedEnabled: ($, { enabled }) => $.evolve({ enabled: () => enabled }),
  },
  subscriptions: () => [
    Subscription.make(
      "snap-shot-enabled",
      Stream.unwrap(
        Effect.map(SettingsCoreApi.SettingsCoreApi, (core) =>
          core.clientSettings.pipe(
            Stream.map((settings) =>
              SnapShotSettingsMessage.ReceivedEnabled({ enabled: settings.snapShotEnabled }),
            ),
          ),
        ),
      ),
    ),
  ],
  view: (h, model) => {
    if (h.reads.desktop) return SnapShotDesktopSettings(h, { props: {} });
    const m = messagesFor(h.reads.i18n.locale);
    return Settings.Page(h).children(
      Settings.Section(h, {
        id: "snap-shot",
        title: m(msg("SnapShots")),
        headerAction: null,
        children: [
          UnavailableGroup(h, m(msg("Only available in the desktop app.")), [
            Settings.Row(h, {
              id: "snap-shot-enabled",
              title: m(msg("SnapShots")),
              description: m(msg("Capture a window and attach it to your current draft.")),
              control: Switch(h, {
                checked: model.enabled,
                disabled: true,
                label: m(msg("Enable snapshots")),
              }),
            }),
          ]),
        ],
      }),
    );
  },
});
