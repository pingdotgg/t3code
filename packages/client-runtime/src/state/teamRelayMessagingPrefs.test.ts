import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";

import {
  EMPTY_LAYOUT,
  groupPingRows,
  moveConversation,
  removeSection,
  saveSection,
  toggleSection,
} from "./pingSidebar.ts";
import { createMessagingPrefsStore, messagingLayout } from "./teamRelayMessagingPrefs.ts";

const REFERENCE = {
  messageId: "e".repeat(64),
  conversationKey: "g:eng",
  author: "Alice",
  excerpt: "Check this",
};

function makePhone(options: {
  readonly notificationsAllowed: boolean;
  readonly diskFull?: () => boolean;
}) {
  let file: string | null = null;
  const scheduled = new Set<string>();
  const open = () =>
    createMessagingPrefsStore(AtomRegistry.make(), {
      read: () => file,
      write: async (json) => {
        if (options.diskFull?.()) throw new Error("disk full");
        file = json;
      },
      scheduleReminder: async ({ id }) => {
        if (options.notificationsAllowed) scheduled.add(id);
        return options.notificationsAllowed;
      },
      cancelReminder: async (id) => {
        scheduled.delete(id);
      },
    });
  return { open, scheduled };
}

const REMINDER = {
  environmentId: "env-1",
  reminder: { ...REFERENCE, remindAt: 2_000 },
  title: "Reminder: Alice",
  body: "Check this",
  nowMs: 1_000,
};

describe("createMessagingPrefsStore", () => {
  it("restores personal sections without losing unread or selected rows on collapse", async () => {
    const phone = makePhone({ notificationsAllowed: true });
    const store = phone.open();
    const starred = moveConversation(EMPTY_LAYOUT, "g:eng", "pinned");
    const design = saveSection(starred, "work", "🎨 Design", "g:eng");
    const grouped = moveConversation(
      moveConversation(design, "g:studio", "work"),
      "g:read",
      "work",
    );
    store.setLayout("workplace", toggleSection(grouped, "work"));
    const restored = phone.open().read();
    expect(messagingLayout(restored, "elsewhere")).toEqual(EMPTY_LAYOUT);
    const layout = messagingLayout(restored, "workplace");
    const rows = ["g:eng", "g:studio", "g:read"].map((key) => ({
      section: "channels" as const,
      key,
      muted: false,
      unreadCount: key === "g:eng" ? 1 : 0,
      mentionCount: 0,
    }));
    const collapsed = groupPingRows(rows, layout, { searching: false, selected: "g:studio" });
    expect(collapsed).toMatchObject([
      { name: "🎨 Design", open: false, unread: 1, rows: rows.slice(0, 2) },
    ]);
    expect(groupPingRows(rows, layout, { searching: true })).toMatchObject([{ open: true, rows }]);
    expect(groupPingRows(rows, removeSection(layout, "work"), { searching: false })).toMatchObject([
      { id: "channels", rows },
    ]);
    await store.clear();
    expect(messagingLayout(phone.open().read(), "workplace")).toEqual(EMPTY_LAYOUT);
  });

  it("leaves nothing for the next person who signs in on this phone", async () => {
    const phone = makePhone({ notificationsAllowed: true });
    const store = phone.open();
    store.toggleSaved({ ...REFERENCE, savedAt: 1 });
    expect(await store.remind(REMINDER)).toBe(true);
    expect(phone.open().read().savedMessages).toHaveLength(1);
    expect(phone.scheduled.size).toBe(1);

    await store.clear();

    const next = phone.open().read();
    expect(next.savedMessages).toEqual([]);
    expect(next.reminders).toEqual([]);
    expect(phone.scheduled.size).toBe(0);
  });

  it("says so when the last person's messages are still on disk", async () => {
    let diskFull = false;
    const phone = makePhone({ notificationsAllowed: true, diskFull: () => diskFull });
    const store = phone.open();
    store.toggleSaved({ ...REFERENCE, savedAt: 1 });
    await store.remind(REMINDER);
    diskFull = true;
    await expect(store.clear()).rejects.toThrow("disk full");
    expect(phone.scheduled.size).toBe(0);
  });

  it("keeps no reminder when notifications are off", async () => {
    const phone = makePhone({ notificationsAllowed: false });
    const store = phone.open();
    expect(await store.remind(REMINDER)).toBe(false);
    expect(store.read().reminders).toEqual([]);
  });
});
