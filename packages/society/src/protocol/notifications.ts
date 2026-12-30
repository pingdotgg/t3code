/**
 * Notifications: short, bodyless pointers that put something in the user's inbox. The full
 * answer is always the agent's normal chat reply; the headline only points the user at it.
 */

export const NOTIFY_HUMAN_KINDS = ["decision", "blocked", "done", "fyi"] as const;
export type NotifyHumanKind = (typeof NOTIFY_HUMAN_KINDS)[number];

/** Kinds the daemon itself may raise, beyond what an agent can send with `notify_human`. */
export const NOTIFICATION_KINDS = [
  "decision",
  "blocked",
  "done",
  "fyi",
  "approval",
  "error",
  "breaker",
  "system",
] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

export const NOTIFICATION_HEADLINE_MAX = 120;

export interface SocietyNotification {
  id: string;
  agent_id: string;
  t3_thread_id: string;
  turn_id: string | null;
  kind: NotificationKind;
  headline: string;
  created_at: string;
  dismissed_at: string | null;
}

export function isNotifyHumanKind(value: unknown): value is NotifyHumanKind {
  return typeof value === "string" && (NOTIFY_HUMAN_KINDS as readonly string[]).includes(value);
}

/**
 * Collapse runs of white space, trim, and cap at {@link NOTIFICATION_HEADLINE_MAX} characters.
 * A capped headline ends with an ellipsis, so the result is never longer than the limit.
 */
export function normalizeHeadline(value: string): string {
  const collapsed = value.replace(/\s+/g, " ").trim();
  if (collapsed.length <= NOTIFICATION_HEADLINE_MAX) return collapsed;
  return `${collapsed.slice(0, NOTIFICATION_HEADLINE_MAX - 1).trimEnd()}…`;
}
