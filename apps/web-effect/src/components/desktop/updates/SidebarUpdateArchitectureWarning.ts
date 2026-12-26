import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { DesktopUpdateStateSchema } from "@t3tools/contracts/ipc";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import { TriangleAlert } from "lucide";

import {
  arm64IntelWarningText,
  showsArm64IntelWarning,
} from "../../../domain/updates/updateLogic.ts";
import { I18n } from "../../../i18n/I18n.ts";
import { messagesFor } from "../../../i18n/messages.ts";
import { Alert, AlertDescription, AlertTitle, LucideIcon } from "../../../ui/index.ts";
import { updateStateSubscription } from "./updateCommands.ts";

const WarningMessage = UiSchema.TaggedEnum({
  ReceivedUpdateState: { state: DesktopUpdateStateSchema },
});

/** apps/web's SidebarUpdateArchitectureWarning: the Intel build running under Rosetta. */
export const SidebarUpdateArchitectureWarning = Html.component({
  name: "SidebarUpdateArchitectureWarning",
  model: Schema.NullOr(DesktopUpdateStateSchema),
  message: WarningMessage,
  reads: { i18n: I18n },
  // The updater's state comes back from the subscription.
  restore: false,
}).make({
  init: () => null,
  // The browser build's updater never reports, so the warning stays out of sight there.
  subscriptions: () => [
    updateStateSubscription("desktop-update-state", (state) =>
      WarningMessage.ReceivedUpdateState({ state }),
    ),
  ],
  update: {
    ReceivedUpdateState: (_, { state }) => state,
  },
  view: (h, state) => {
    if (state === null || !showsArm64IntelWarning(state)) return h.div.class("hidden");
    const m = messagesFor(h.reads.i18n.locale);
    return Alert(h, { variant: "warning" }).children(
      LucideIcon(h, TriangleAlert, { size: 16 }),
      AlertTitle(h).children(m(msg("Intel build on Apple Silicon"))),
      AlertDescription(h).children(arm64IntelWarningText(state, m)),
    );
  },
});
