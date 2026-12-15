import { ProviderDriverKind } from "@t3tools/contracts";

export const CLAUDE_PROVIDER = ProviderDriverKind.make("claudeAgent");
/** The query exited before the turn attached, so the prompt was never offered. */
export const CLAUDE_QUERY_ENDED_BEFORE_TURN_DETAIL =
  "Claude provider query ended before the turn could start.";
