import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";

import { createMessagingPrefsStore } from "./teamRelayMessagingPrefs.ts";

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
