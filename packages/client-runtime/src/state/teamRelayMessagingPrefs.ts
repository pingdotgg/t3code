import type {
  MessagingConversationNotify,
  MessagingNotifications,
} from "@t3tools/contracts/settings";
import type { TeamRelayChatChannel } from "@t3tools/contracts/teamRelayChat";
import { EMPTY_SECTIONS, type PingLayout } from "./pingSidebar.ts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  EMPTY_MESSAGING_PREFS,
  MessagingConversationPrefs,
  addMessageReminder,
  toggleConversationMute,
  togglePinnedConversation,
  toggleSavedMessage,
  withConversationNotifyLevel,
  type MessagingReminderItem,
  type SavedMessagingItem,
} from "./teamRelayMessagingActions.ts";

export function messagingLayout(prefs: MessagingConversationPrefs, scope: string): PingLayout {
  return {
    ...(prefs.sections?.[scope] ?? EMPTY_SECTIONS),
    pinnedConversations: prefs.pinnedConversations,
  };
}

export const MESSAGING_PREFS_FILE = "messaging-prefs.json";

const decodePrefs = Schema.decodeUnknownOption(Schema.fromJsonString(MessagingConversationPrefs));
const encodePrefs = Schema.encodeUnknownOption(Schema.fromJsonString(MessagingConversationPrefs));

interface ConversationNotifyInput {
  readonly key: string;
  readonly kind: TeamRelayChatChannel["kind"] | "confidential";
  readonly global: MessagingNotifications;
}

/** Each phone app's storage and, where it has them, its scheduled notifications. */
export interface MessagingPrefsDevice {
  /** Synchronous, so a change made right after launch can't overwrite the saved file. */
  readonly read: () => string | null;
  readonly write: (json: string) => Promise<void>;
  /** Resolves false when this phone won't show the notification. */
  readonly scheduleReminder?: (input: {
    readonly id: string;
    readonly environmentId: string;
    readonly reminder: MessagingReminderItem;
    readonly title: string;
    readonly body: string;
  }) => Promise<boolean>;
  readonly cancelReminder?: (id: string) => Promise<void>;
}

const reminderId = (messageId: string) => `messaging-reminder:${messageId}`;

/** Muted, pinned and saved items and reminders, kept on this phone for the signed-in person. */
export function createMessagingPrefsStore(
  registry: AtomRegistry.AtomRegistry,
  device: MessagingPrefsDevice,
) {
  const atom = Atom.make<MessagingConversationPrefs>(EMPTY_MESSAGING_PREFS).pipe(
    Atom.keepAlive,
    Atom.withLabel("messaging-prefs"),
  );
  let loaded = false;
  let signOuts = 0;

  const load = () => {
    if (loaded) return;
    loaded = true;
    const json = device.read();
    const parsed = json === null ? Option.none() : decodePrefs(json);
    if (Option.isSome(parsed)) registry.set(atom, parsed.value);
  };
  const read = () => {
    load();
    return registry.get(atom);
  };
  const write = async (next: MessagingConversationPrefs) => {
    registry.set(atom, next);
    const json = encodePrefs(next);
    if (Option.isSome(json)) await device.write(json.value);
  };
  /** A choice that couldn't be saved still holds until the app closes. */
  const save = (next: MessagingConversationPrefs) => void write(next).catch(() => undefined);

  return {
    atom,
    load,
    read,
    setNotifyLevel: (
      input: ConversationNotifyInput & { readonly level: MessagingConversationNotify },
    ) => save(withConversationNotifyLevel(read(), input)),
    toggleMute: (input: ConversationNotifyInput) => save(toggleConversationMute(read(), input)),
    setLayout: (scope: string, layout: PingLayout) => {
      const prefs = read();
      const { pinnedConversations, ...sections } = layout;
      save({ ...prefs, pinnedConversations, sections: { ...prefs.sections, [scope]: sections } });
    },
    togglePin: (conversationKey: string) => save(togglePinnedConversation(read(), conversationKey)),
    toggleSaved: (item: SavedMessagingItem): boolean => {
      const result = toggleSavedMessage(read(), item);
      save(result.prefs);
      return result.saved;
    },
    /** Resolves false, keeping nothing, when the reminder can't fire. */
    remind: async (input: {
      readonly environmentId: string;
      readonly reminder: MessagingReminderItem;
      readonly title: string;
      readonly body: string;
      readonly nowMs: number;
    }): Promise<boolean> => {
      const { nowMs, ...notification } = input;
      const id = reminderId(input.reminder.messageId);
      const startedAt = signOuts;
      const scheduled = await device.scheduleReminder?.({ ...notification, id });
      if (scheduled !== true) return false;
      if (startedAt !== signOuts) {
        await device.cancelReminder?.(id);
        return false;
      }
      save(addMessageReminder(read(), input.reminder, nowMs));
      return true;
    },
    /**
     * Signing out: the next person on this phone must not see or be reminded of these messages.
     * Rejects when the saved file still has them.
     */
    clear: async (): Promise<void> => {
      signOuts += 1;
      const { reminders } = read();
      const [emptied] = await Promise.allSettled([
        write(EMPTY_MESSAGING_PREFS),
        ...reminders.map((reminder) => device.cancelReminder?.(reminderId(reminder.messageId))),
      ]);
      if (emptied.status === "rejected") throw emptied.reason;
    },
  };
}
