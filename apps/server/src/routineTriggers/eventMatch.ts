import type { ScheduledTaskSchedule } from "@t3tools/contracts/scheduledTask";

type SlackSchedule = Extract<ScheduledTaskSchedule, { type: "slack_message" | "slack_mention" }>;
type GmailSchedule = Extract<ScheduledTaskSchedule, { type: "gmail_received" }>;

/** A Slack message as the bot's app heard it. */
export interface SlackMessageEvent {
  readonly channel: string;
  readonly user: string | undefined;
  readonly text: string;
  readonly ts: string;
  readonly threadTs?: string;
  readonly mentionsBot: boolean;
  readonly fromSelf: boolean;
  readonly fromBot: boolean;
  /** From the message's metadata when a routine posted it. */
  readonly hops?: number;
}

export interface MailEvent {
  readonly from: string;
  readonly subject: string;
  readonly snippet: string;
}

const contains = (haystack: string, needle: string) =>
  haystack.toLowerCase().includes(needle.toLowerCase());

export function matchSlack(schedule: SlackSchedule, message: SlackMessageEvent): boolean {
  if (schedule.channel !== undefined && schedule.channel !== message.channel) return false;
  if (schedule.type === "slack_mention") return message.mentionsBot;
  if (schedule.keyword !== undefined && !contains(message.text, schedule.keyword)) return false;
  if (schedule.regex !== undefined && !new RegExp(schedule.regex, "iu").test(message.text))
    return false;
  return true;
}

export function matchGmail(schedule: GmailSchedule, mail: MailEvent): boolean {
  if (schedule.from !== undefined && !contains(mail.from, schedule.from)) return false;
  if (schedule.subjectContains !== undefined && !contains(mail.subject, schedule.subjectContains))
    return false;
  return true;
}
