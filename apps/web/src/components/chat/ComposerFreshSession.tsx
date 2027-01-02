import { mSource, msg } from "gt-react";
import { EraserIcon, ShipWheelIcon } from "lucide-react";

import type { MessageResolver } from "../../i18n/messages";

import type { ComposerBannerStackItem } from "./ComposerBannerStack";

/** Shown while `/clear` is armed; dismissing it keeps the current conversation. */
export function freshSessionBannerItem(
  onUndo: () => void,
  resolve: MessageResolver = mSource,
): ComposerBannerStackItem {
  return {
    id: "fresh-session",
    variant: "info",
    icon: <EraserIcon />,
    title: resolve(msg("Your next message starts a fresh session")),
    description: resolve(msg("The agent won't see earlier messages in this thread.")),
    dismissLabel: resolve(msg("Keep the current session")),
    onDismiss: onUndo,
  };
}

/** Shown while a draft will start as a captain; dismissing it starts an ordinary thread. */
export function captainDraftBannerItem(
  onUndo: () => void,
  resolve: MessageResolver = mSource,
): ComposerBannerStackItem {
  return {
    id: "captain-draft",
    variant: "info",
    icon: <ShipWheelIcon />,
    title: resolve(msg("This thread starts as a captain")),
    description: resolve(msg("It runs other threads for you and messages you when it matters.")),
    dismissLabel: resolve(msg("Start an ordinary thread")),
    onDismiss: onUndo,
  };
}
