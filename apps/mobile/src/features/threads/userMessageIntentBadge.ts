import type {
  OrchestrationV2TurnItem,
  OrchestrationV2UserMessageInputIntent,
} from "@t3tools/contracts";
import { mSource, msg } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";

export interface UserMessageIntentBadgePresentation {
  readonly label: string | null;
  readonly problemLabel?: string;
  readonly accessibilityLabel: string;
}

export function resolveUserMessageIntentBadge(
  intent: OrchestrationV2UserMessageInputIntent | undefined,
  status?: OrchestrationV2TurnItem["status"],
  resolve: MessageResolver = mSource,
): UserMessageIntentBadgePresentation | null {
  const isSteer = intent === "steer" || intent === "promoted_queued_to_steer";
  // A queued message whose turn could not start is failed.
  if (status === "failed") {
    const notSent = resolve(msg("Not sent"));
    return {
      label: isSteer
        ? resolve(msg({ context: "badge, message sent into the running turn" })`Steer`)
        : null,
      problemLabel: notSent,
      accessibilityLabel: notSent,
    };
  }
  if (isSteer && status === "cancelled") {
    return {
      label: resolve(msg({ context: "badge, message sent into the running turn" })`Steer`),
      problemLabel: resolve(msg({ context: "steer status" })`Cancelled`),
      accessibilityLabel: resolve(
        msg("Stopped before the agent confirmed reading this. It may not have been delivered."),
      ),
    };
  }
  if (isSteer && status === "pending") {
    return {
      label: resolve(msg("Steer · waiting to be read")),
      accessibilityLabel: resolve(
        msg("Steer waiting for the agent to read it after the running command finishes"),
      ),
    };
  }
  switch (intent) {
    case "steer":
      return {
        label: resolve(msg({ context: "badge, message sent into the running turn" })`Steer`),
        accessibilityLabel: resolve(msg("Steered the active turn")),
      };
    case "promoted_queued_to_steer":
      return {
        label: resolve(msg({ context: "badge, message sent into the running turn" })`Steer`),
        accessibilityLabel: resolve(
          msg("Originally queued, then promoted to steer the active turn"),
        ),
      };
    case "queued_turn":
    case "turn_start":
    case undefined:
      return null;
  }
}
