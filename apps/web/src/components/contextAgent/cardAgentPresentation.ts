import type { ContextAgentBoardAgentRole } from "@t3tools/contracts";
import {
  BotIcon,
  ListChecksIcon,
  MergeIcon,
  ShieldCheckIcon,
  TargetIcon,
  type LucideIcon,
} from "lucide-react";

export const CARD_AGENT_ROLE_ICONS = {
  card: BotIcon,
  card_verify: ListChecksIcon,
  outcome_verify: TargetIcon,
  goal_verify: ShieldCheckIcon,
  goal_merge: MergeIcon,
} satisfies Record<ContextAgentBoardAgentRole, LucideIcon>;
