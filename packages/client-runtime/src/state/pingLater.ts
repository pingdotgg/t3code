// oxlint-disable effecttsgo/global-date -- Local calendar arithmetic for the client’s date and time picker.
import type {
  PingLaterItem,
  PingScheduledMessage,
  PingStateEntries,
  PingStateUpdate,
} from "@t3tools/contracts/pingState";
import type { SavedMessagingItem } from "./teamRelayMessagingActions.ts";

export const savedItem = (entry: SavedMessagingItem): PingLaterItem => ({
  conversationKey: entry.conversationKey,
  eventId: entry.messageId,
  ...(entry.conversationKey.startsWith("g:") ? { text: entry.excerpt } : {}),
  state: "in_progress",
  createdAt: entry.savedAt,
});

export function savedMessages(entries: PingStateEntries<"later">): SavedMessagingItem[] {
  return Object.values(entries).flatMap(({ value }) =>
    value?.conversationKey && value.eventId
      ? [
          {
            messageId: value.eventId,
            conversationKey: value.conversationKey,
            excerpt: value.text ?? "",
            author: "",
            savedAt: value.createdAt,
          },
        ]
      : [],
  );
}

export function setReminder(item: PingLaterItem, at: number | null): PingLaterItem {
  const { remindAt: _, notifiedBy: _key, ...rest } = item;
  return at === null ? rest : { ...rest, state: "in_progress", remindAt: at };
}

export function scheduleMessage(
  id: string,
  message: Omit<PingScheduledMessage, "state">,
): PingStateUpdate {
  return {
    doc: "scheduled",
    changes: [{ id, expectedUpdatedAt: null, value: { ...message, state: "pending" } }],
  };
}

export const editableMessage = ({
  state: _,
  eventId: _event,
  error: _error,
  holdUntil: _hold,
  retryAt: _retry,
  signedAt: _signedAt,
  ...message
}: PingScheduledMessage) => message;

export const localTimeInput = (at: number) => {
  const date = new Date(at);
  return new Date(at - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
};
export function tomorrowMorning(now: number) {
  const date = new Date(now);
  date.setDate(date.getDate() + 1);
  return date.setHours(9, 0, 0, 0);
}

/** Resolve a leading recipient only. Names in the message are never additional recipients. */
export function reminderTarget(
  args: string,
  overview: import("@t3tools/contracts/teamRelayChat").TeamRelayChatOverview,
  picked: import("./pingSidebar.ts").PingDraft["picked"],
) {
  const starts = (name: string) => args.toLowerCase().startsWith(name.toLowerCase() + " ");
  if (args.startsWith("#")) {
    const matches = overview.channels.filter(
      (c) =>
        (c.kind === "public" || c.kind === "private") &&
        c.member &&
        !c.archived &&
        starts("#" + c.name),
    );
    const channel = matches[0];
    return matches.length === 1 && channel
      ? { groupId: channel.groupId, rest: args.slice(channel.name.length + 2) }
      : null;
  }
  const all = overview.people
    .filter(
      (person) =>
        person.pubkey !== overview.me && !person.sameAs && starts("@" + person.displayName),
    )
    .sort((a, b) => b.displayName.length - a.displayName.length);
  const matches = all.filter((p) => p.displayName.length === all[0]?.displayName.length);
  const person =
    matches.length === 1
      ? matches[0]
      : matches.find((p) => picked.some((choice) => choice.pubkey === p.pubkey));
  return person ? { pubkey: person.pubkey, rest: args.slice(person.displayName.length + 2) } : null;
}
