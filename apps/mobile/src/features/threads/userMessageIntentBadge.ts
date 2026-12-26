import type { resolveUserMessageDelivery } from "@t3tools/client-runtime/user-message";
import type { OrchestrationV2UserMessageInputIntent } from "@t3tools/contracts/orchestrationV2";
import { mSource, msg } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";

export interface UserMessageIntentBadgePresentation {
  readonly label: string | null;
  readonly problemLabel?: string;
  readonly accessibilityLabel: string;
}

export function resolveUserMessageIntentBadge(
  intent: OrchestrationV2UserMessageInputIntent | undefined,
  delivery: ReturnType<typeof resolveUserMessageDelivery>,
  resolve: MessageResolver = mSource,
): UserMessageIntentBadgePresentation | null {
  if (delivery === null) return null;
  const label = delivery.isSteer
    ? resolve(msg({ context: "badge, message sent into the running turn" })`Steer`)
    : null;
  switch (delivery.state) {
    case "failed": {
      const notSent = resolve(msg("Not sent"));
      return { label, problemLabel: notSent, accessibilityLabel: notSent };
    }
    case "cancelled":
      return {
        label,
        problemLabel: resolve(msg({ context: "steer status" })`Cancelled`),
        accessibilityLabel: resolve(
          msg("Stopped before the agent confirmed reading this. It may not have been delivered."),
        ),
      };
    case "unread":
      return {
        label: resolve(msg("Steer · waiting to be read")),
        accessibilityLabel: resolve(
          msg("Steer waiting for the agent to read it after the running command finishes"),
        ),
      };
    case "delivered":
      return {
        label,
        accessibilityLabel: resolve(
          intent === "promoted_queued_to_steer"
            ? msg("Originally queued, then promoted to steer the active turn")
            : msg("Steered the active turn"),
        ),
      };
  }
}
