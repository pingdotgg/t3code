import { asksEvan, readableSlackText } from "./slackAsk.logic";
import type { DeskItem, DeskResult } from "./paint.logic";
import { scheduleWake, type ScheduleSpan } from "./schedule.logic";

export type SlackMessage = {
  readonly id: string;
  readonly text: string;
  readonly where: string;
  readonly channel?: string;
  readonly threadTs?: string;
  readonly messageTs?: string;
  readonly senderId?: string;
};

export type SlackSourceMessage = {
  readonly channel: string;
  readonly ts: string;
  readonly user?: string;
  readonly text?: string;
  /** Set on a reply. Absent on a top-level message, whose thread root is its own ts. */
  readonly threadTs?: string;
};

/** One card per thread. The title and messageTs are the latest ask in that thread. */
export const slackCards = (
  messages: readonly SlackSourceMessage[],
  evanUserId: string,
): readonly SlackMessage[] => {
  const byThread = new Map<string, SlackMessage>();
  for (const message of messages) {
    if (!message.text || message.user === evanUserId) continue;
    const text = readableSlackText(message.text, evanUserId);
    if (!asksEvan(text)) continue;
    const threadTs =
      message.threadTs && message.threadTs !== message.ts ? message.threadTs : message.ts;
    const key = `${message.channel}/${threadTs}`;
    const current = byThread.get(key);
    if (current?.messageTs !== undefined && current.messageTs >= message.ts) continue;
    byThread.set(key, {
      id: `slack-${message.channel}-${threadTs}`,
      text,
      where: "Slack",
      channel: message.channel,
      threadTs,
      messageTs: message.ts,
      ...(message.user ? { senderId: message.user } : {}),
    });
  }
  return [...byThread.values()].sort((a, b) =>
    (a.messageTs ?? "") < (b.messageTs ?? "") ? 1 : -1,
  );
};

/** Keeps an already stored thread when a later hour does not mention it again. */
export const mergeSlackItems = (
  previous: readonly DeskItem[],
  fresh: readonly DeskItem[],
): readonly DeskItem[] => {
  const byThread = new Map<string, DeskItem>();
  for (const item of [...previous, ...fresh]) {
    if (!item.channel || !item.threadTs || item.hidden) continue;
    const key = `${item.channel}/${item.threadTs}`;
    const prior = byThread.get(key);
    if (!prior) {
      byThread.set(key, item);
      continue;
    }
    const newer = (item.messageTs ?? "") >= (prior.messageTs ?? "") ? item : prior;
    const older = newer === item ? prior : item;
    const suggested = newer.suggested ?? older.suggested;
    byThread.set(key, {
      ...newer,
      ...(suggested === undefined ? {} : { suggested }),
    });
  }
  return [...byThread.values()].sort((a, b) =>
    (a.messageTs ?? "") < (b.messageTs ?? "") ? 1 : -1,
  );
};

export type SlackWake =
  | { readonly wake: false }
  | { readonly wake: true; readonly span: ScheduleSpan; readonly result: DeskResult };

export const slackWake = (input: {
  readonly now: Date;
  readonly lastCovered: Date;
  readonly messages: readonly SlackMessage[];
  readonly threadId: string;
  readonly suggestions?: Readonly<Record<string, string>>;
}): SlackWake => {
  const span = scheduleWake("slack", input.now, input.lastCovered);
  if (span === null) return { wake: false };
  if (input.messages.length === 0) {
    return {
      wake: true,
      span,
      result: { show: false, threadId: input.threadId, items: [] },
    };
  }
  return {
    wake: true,
    span,
    result: {
      show: true,
      threadId: input.threadId,
      items: input.messages.map((message) => {
        const suggested = input.suggestions?.[message.id];
        return {
          id: message.id,
          title: message.text,
          reason: message.where,
          ...(suggested === undefined ? {} : { suggested }),
          ...(message.channel === undefined ? {} : { channel: message.channel }),
          ...(message.threadTs === undefined ? {} : { threadTs: message.threadTs }),
          ...(message.senderId ? { senderId: message.senderId } : {}),
          ...(message.messageTs === undefined ? {} : { messageTs: message.messageTs }),
        };
      }),
    },
  };
};
