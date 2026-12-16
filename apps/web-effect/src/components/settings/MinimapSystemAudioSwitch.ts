import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import * as Schema from "effect/Schema";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { MinimapSystemAudio } from "../../lib/minimapAudioSync.ts";
import { Switch } from "../../ui/index.ts";
import { settingTitle } from "./CoreSettingsSearch.ts";

export const MinimapSystemAudioSwitchMessage = UiSchema.TaggedEnum({ Toggled: {} });

/** apps/web's "Sync minimap to system audio" switch: kept on this device, not with settings. */
export const MinimapSystemAudioSwitch = Html.component({
  name: "MinimapSystemAudioSwitch",
  model: Schema.Struct({}),
  message: MinimapSystemAudioSwitchMessage,
  reads: { i18n: I18n, sync: MinimapSystemAudio },
}).make({
  init: () => ({}),
  update: {
    Toggled: ($) => $.run(MinimapSystemAudio.set(!$.reads.sync)),
  },
  view: (h) =>
    Switch(h, {
      checked: h.reads.sync,
      label: settingTitle("minimap-system-audio", messagesFor(h.reads.i18n.locale)),
      onToggle: MinimapSystemAudioSwitchMessage.Toggled(),
    }),
});
