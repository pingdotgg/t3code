import type { SlackChannelId, SlackMessage, SlackPerson, SlackTs } from "@t3tools/contracts";

export type SlackReaderItem =
  | { kind: "day"; key: string; dayStartMs: number }
  | { kind: "new"; key: string }
  | { kind: "run"; key: string; author: SlackPerson | null; messages: ReadonlyArray<SlackMessage> };

const RUN_GAP_MS = 5 * 60_000;

function slackTsMs(ts: SlackTs): number {
  return Math.round(Number(ts) * 1000);
}

const zonedFormatters = new Map<string, Intl.DateTimeFormat>();

function zonedFields(ms: number, timeZone: string) {
  let formatter = zonedFormatters.get(timeZone);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    zonedFormatters.set(timeZone, formatter);
  }
  const parts = formatter.formatToParts(ms);
  const field = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((part) => part.type === type)?.value);
  return {
    year: field("year"),
    month: field("month"),
    day: field("day"),
    hour: field("hour"),
    minute: field("minute"),
    second: field("second"),
  };
}

function zoneOffsetMs(ms: number, timeZone: string): number {
  const fields = zonedFields(ms, timeZone);
  const wallClock = Date.UTC(
    fields.year,
    fields.month - 1,
    fields.day,
    fields.hour,
    fields.minute,
    fields.second,
  );
  return wallClock - Math.floor(ms / 1000) * 1000;
}

/** The instant the local day containing `ms` began in `timeZone`. */
export function slackDayStartMs(ms: number, timeZone: string): number {
  const { year, month, day } = zonedFields(ms, timeZone);
  const midnightAsUtc = Date.UTC(year, month - 1, day);
  // The offset at midnight can differ from the offset at `ms` across a daylight-saving change.
  const guess = midnightAsUtc - zoneOffsetMs(midnightAsUtc, timeZone);
  return midnightAsUtc - zoneOffsetMs(guess, timeZone);
}

export function isSlackThreadParent(message: SlackMessage): boolean {
  return (message.replyCount ?? 0) > 0;
}

function samePerson(a: SlackPerson | null, b: SlackPerson | null): boolean {
  if (a === null || b === null) return false;
  if (a.id !== undefined || b.id !== undefined) return a.id === b.id;
  return a.name !== null && a.name === b.name;
}

/**
 * Day and "New" dividers plus runs: one person's consecutive messages on one local day, each
 * less than five minutes after the one before. A thread parent and the first unread message
 * always start a run, and the message after a thread parent starts the next one.
 */
export function slackReaderItems(input: {
  messages: ReadonlyArray<SlackMessage>;
  firstUnreadTs: string | undefined;
  timeZone: string;
}): ReadonlyArray<SlackReaderItem> {
  const items: SlackReaderItem[] = [];
  let runMessages: SlackMessage[] = [];
  let previous: SlackMessage | null = null;
  let previousDay: number | null = null;

  for (const message of input.messages) {
    const ms = slackTsMs(message.ts);
    const day = slackDayStartMs(ms, input.timeZone);
    const newDay = day !== previousDay;
    const firstUnread = message.ts === input.firstUnreadTs;
    if (newDay) items.push({ kind: "day", key: `day:${day}`, dayStartMs: day });
    if (firstUnread) items.push({ kind: "new", key: "new" });

    const continues =
      previous !== null &&
      !newDay &&
      !firstUnread &&
      !isSlackThreadParent(message) &&
      !isSlackThreadParent(previous) &&
      samePerson(previous.author, message.author) &&
      ms - slackTsMs(previous.ts) < RUN_GAP_MS;
    if (continues) {
      runMessages.push(message);
    } else {
      runMessages = [message];
      items.push({
        kind: "run",
        key: `run:${message.ts}`,
        author: message.author,
        messages: runMessages,
      });
    }
    previous = message;
    previousDay = day;
  }
  return items;
}

/**
 * Slack's archive link for one message, which Slack opens in the signed-in workspace. A reply
 * carries its thread so the link opens inside it.
 */
export function slackMessageUrl(channelId: SlackChannelId, message: SlackMessage): string {
  const url = `https://slack.com/archives/${channelId}/p${message.ts.replace(".", "")}`;
  return message.threadTs === undefined || message.threadTs === message.ts
    ? url
    : `${url}?thread_ts=${message.threadTs}&cid=${channelId}`;
}
