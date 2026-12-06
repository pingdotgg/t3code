import type { ContextAgentBoardAgent, ContextAgentBoardAgentRole } from "@t3tools/contracts";
import { msg } from "gt-react";
import {
  BotIcon,
  ListChecksIcon,
  MergeIcon,
  ShieldCheckIcon,
  TargetIcon,
  type LucideIcon,
} from "lucide-react";

import type { MessageResolver } from "~/i18n/messages";

export const CARD_AGENT_ROLE_ICONS = {
  card: BotIcon,
  card_verify: ListChecksIcon,
  outcome_verify: TargetIcon,
  goal_verify: ShieldCheckIcon,
  goal_merge: MergeIcon,
} satisfies Record<ContextAgentBoardAgentRole, LucideIcon>;

/** What the agent is for: the card it works on, or what it checks or resolves. */
export function cardAgentTitle(agent: ContextAgentBoardAgent, resolve: MessageResolver): string {
  const card = agent.cardTitle ?? agent.cardId ?? agent.name;
  switch (agent.role) {
    case "card":
      return card;
    case "card_verify":
      return resolve(
        msg("Check {card}", { card, $context: "a context-agent agent checking a card" }),
      );
    case "outcome_verify":
    case "goal_verify":
    case "goal_merge":
      return cardAgentRoleLabel(agent.role, resolve);
  }
}

/** The agent's role alone, without the card it belongs to. */
export function cardAgentRoleLabel(
  role: ContextAgentBoardAgentRole,
  resolve: MessageResolver,
): string {
  switch (role) {
    case "card":
      return resolve(msg("Card agent", { $context: "a context-agent agent doing a card's work" }));
    case "card_verify":
      return resolve(msg("Card check", { $context: "a context-agent agent checking a card" }));
    case "outcome_verify":
      return resolve(
        msg("Outcome check", { $context: "a context-agent agent checking a Goal outcome" }),
      );
    case "goal_verify":
      return resolve(
        msg("Goal check", { $context: "a context-agent agent checking the Goal branch" }),
      );
    case "goal_merge":
      return resolve(
        msg("Branch conflicts", {
          $context: "a context-agent agent resolving the Goal branch's merge conflicts",
        }),
      );
  }
}
