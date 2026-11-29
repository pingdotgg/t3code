import {
  compareSlackTs,
  maxSlackTs,
  type SlackConversation,
  type SlackConversationRef,
  type SlackConversationSummary,
  type SlackMessage,
  type SlackRow,
  type SlackTs,
} from "@t3tools/contracts";

export type SlackActivityFilter = "needs-you" | "all";

export function filterSlackActivity(
  rows: ReadonlyArray<SlackRow>,
  filter: SlackActivityFilter,
): ReadonlyArray<SlackRow> {
  if (filter === "all") return rows;
  return rows.filter((row) => row.reason !== "thread");
}

export function groupSlackRows(rows: ReadonlyArray<SlackRow>): {
  readonly fresh: ReadonlyArray<SlackRow>;
  readonly earlier: ReadonlyArray<SlackRow>;
} {
  return {
    fresh: rows.filter((row) => row.unread),
    earlier: rows.filter((row) => !row.unread),
  };
}

export function slackReadMarker(
  conversation: Pick<SlackConversation, "slackLastReadTs" | "seenTs">,
): SlackTs | undefined {
  return maxSlackTs(conversation.slackLastReadTs, conversation.seenTs);
}

export function slackNewMessagesDivider(
  messages: ReadonlyArray<SlackMessage>,
  marker: SlackTs | undefined,
): { readonly index: number; readonly count: number } | null {
  if (marker === undefined) return null;
  const index = messages.findIndex((message) => compareSlackTs(message.ts, marker) > 0);
  if (index <= 0) return null;
  return { index, count: messages.length - index };
}

export function mergeSlackMessages(
  ...pages: ReadonlyArray<ReadonlyArray<SlackMessage>>
): ReadonlyArray<SlackMessage> {
  const byTs = new Map<SlackTs, SlackMessage>();
  for (const page of pages) {
    for (const message of page) byTs.set(message.ts, message);
  }
  return [...byTs.values()].toSorted((a, b) => compareSlackTs(a.ts, b.ts));
}

export function newestSlackTs(messages: ReadonlyArray<SlackMessage>): SlackTs | undefined {
  return maxSlackTs(...messages.map((message) => message.ts));
}

export function shouldMarkSlackSeen(input: {
  readonly newestTs: SlackTs | undefined;
  readonly seenTs: SlackTs | undefined;
}): boolean {
  if (input.newestTs === undefined) return false;
  return input.seenTs === undefined || compareSlackTs(input.newestTs, input.seenTs) > 0;
}

export function canMarkSlackUnseen(input: {
  readonly newestTs: SlackTs | undefined;
  readonly slackLastReadTs: SlackTs | undefined;
}): boolean {
  if (input.newestTs === undefined) return false;
  return (
    input.slackLastReadTs === undefined || compareSlackTs(input.newestTs, input.slackLastReadTs) > 0
  );
}

export function slackConversationRefreshes(
  summary: SlackConversationSummary,
  ref: SlackConversationRef,
): boolean {
  return (
    (summary.kind === "channel" || summary.kind === "private-channel") && ref.threadTs === undefined
  );
}

export function slackTsToIso(ts: SlackTs): string {
  return new Date(Number(ts) * 1000).toISOString();
}

export function slackPersonInitials(name: string | null): string {
  const words = name?.trim().split(/\s+/).filter(Boolean) ?? [];
  if (words.length === 0) return "?";
  const letters =
    words.length === 1
      ? [...words[0]!].slice(0, 2)
      : words.slice(0, 2).map((word) => [...word][0]!);
  return letters.join("").toUpperCase();
}

export function slackMentionNames(
  messages: ReadonlyArray<SlackMessage>,
  viewer: { readonly id: string; readonly label: string } | undefined,
): ReadonlyMap<string, string> {
  const names = new Map<string, string>();
  if (viewer !== undefined) names.set(viewer.id, viewer.label);
  for (const { author } of messages) {
    if (author?.id !== undefined && author.name !== null && author.name !== "") {
      names.set(author.id, author.name);
    }
  }
  return names;
}
