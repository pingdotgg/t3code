import type { BotMemoryItem, BotsMemoryListResult } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  coveredFor,
  secureWhileOpen,
  deletedNote,
  memoryCountLabel,
  memoryEmptyCopy,
  memoryRecordingLine,
  memoryRowLabels,
  memoryScreenState,
  withNextPage,
  withoutItem,
} from "./memoryScreenModel";

const item = (n: number, more: Partial<BotMemoryItem> = {}): BotMemoryItem => ({
  key: `memory/items/2026-12-13T0${n}:00:00.000Z-run-${n}-0-abcdef`,
  kind: "seen",
  bot: "books",
  project: "/repos/invincible/",
  run: `run-${n}`,
  at: `2026-12-13T0${n}:00:00.000Z`,
  sources: ["gmail"],
  text: `Item ${n}`,
  redacted: false,
  ...more,
});

const list = (items: ReadonlyArray<BotMemoryItem>, more: Partial<BotsMemoryListResult> = {}) => ({
  items,
  next: null,
  total: items.length,
  cap: 20_000,
  recording: true,
  ...more,
});

describe("the Memory screen's state", () => {
  it("tells a client without operate access why it can't read, before anything else", () => {
    expect(
      memoryScreenState({ list: list([item(1)]), error: null, canOperate: false, connected: true }),
    ).toEqual({ kind: "noAccess" });
  });

  it("loads, fails with the server's reason, or keeps the last list while disconnected", () => {
    expect(
      memoryScreenState({ list: null, error: null, canOperate: true, connected: true }),
    ).toEqual({ kind: "loading" });
    expect(
      memoryScreenState({ list: null, error: "refused", canOperate: true, connected: true }),
    ).toEqual({ kind: "error", message: "refused" });
    expect(
      memoryScreenState({ list: null, error: null, canOperate: true, connected: false }),
    ).toEqual({ kind: "offline" });
    const kept = list([item(1)]);
    expect(
      memoryScreenState({ list: kept, error: null, canOperate: true, connected: false }),
    ).toEqual({ kind: "ready", list: kept, offline: true });
  });
});

describe("an item's labels", () => {
  it("names its kind, bot, project folder and sources, and says why any server is one", () => {
    const labels = memoryRowLabels(
      item(1, { kind: "task", sources: ["*"], redacted: true, text: "Asked: <b>x</b>" }),
    );
    expect(labels).toEqual({
      kind: "Task",
      bot: "@books",
      project: "invincible",
      sources: [
        {
          label: "any server",
          why: "Any server: the bot had no wall, so its task could reach every server it was given.",
        },
      ],
      redacted: "secret removed",
      long: false,
    });
    expect(memoryRowLabels(item(2, { kind: "fact" })).kind).toBe("Noted");
    expect(memoryRowLabels(item(2)).sources).toEqual([{ label: "gmail", why: null }]);
  });

  it("collapses an item past 480 characters or 6 lines", () => {
    expect(memoryRowLabels(item(1, { text: "x".repeat(480) })).long).toBe(false);
    expect(memoryRowLabels(item(1, { text: "x".repeat(481) })).long).toBe(true);
    expect(memoryRowLabels(item(1, { text: "a\nb\nc\nd\ne\nf" })).long).toBe(false);
    expect(memoryRowLabels(item(1, { text: "a\nb\nc\nd\ne\nf\ng" })).long).toBe(true);
  });
});

describe("the header and empty page", () => {
  it("says the count of the cap, and at the cap that the oldest go", () => {
    expect(memoryCountLabel(list([item(1)], { total: 6 }))).toBe("6 of 20,000 kept");
    expect(memoryCountLabel(list([], { total: 20_000 }))).toBe(
      "20,000 of 20,000 kept: the oldest go first",
    );
  });

  it("says whether recording is on, in the header and on the empty page", () => {
    expect(memoryRecordingLine(false)).toMatch(/^Recording is off/);
    expect(memoryRecordingLine(true)).toMatch(/secrets removed\.$/);
    expect(memoryEmptyCopy(true).detail).toMatch(/Recording is on\.$/);
    expect(memoryEmptyCopy(false).detail).toMatch(/Recording is off\.$/);
  });
});

describe("pages and deletes", () => {
  it("adds the next page after the list, an item already shown once", () => {
    const first = list([item(3), item(2)], { next: item(2).key, total: 3 });
    const merged = withNextPage(first, list([item(2), item(1)], { total: 3 }));
    expect(merged.items.map((one) => one.text)).toEqual(["Item 3", "Item 2", "Item 1"]);
    expect(merged.next).toBeNull();
  });

  it("keeps the current recording state when a stale page arrives after a toggle", () => {
    const toggledOff = list([item(2)], { next: item(2).key, total: 2, recording: false });
    const stalePage = list([item(1)], { total: 2, recording: true });
    expect(withNextPage(toggledOff, stalePage).recording).toBe(false);
  });

  it("takes a deleted item out, counting it only when the server removed it", () => {
    const shown = list([item(2), item(1)]);
    expect(withoutItem(shown, item(1).key, true)).toMatchObject({ total: 1 });
    expect(withoutItem(shown, item(1).key, false)).toMatchObject({ total: 2 });
    expect(withoutItem(shown, item(1).key, true).items.map((one) => one.text)).toEqual(["Item 2"]);
  });

  it("says when the database's log still holds a delete", () => {
    expect(deletedNote(true)).toBeNull();
    expect(deletedNote(false)).toMatch(/until its next checkpoint/);
  });
});

describe("the app switcher's snapshot", () => {
  it("is covered on iOS whenever the app isn't active, and left to the secure window on Android", () => {
    expect(coveredFor("ios", "active")).toBe(false);
    expect(coveredFor("ios", "inactive")).toBe(true);
    expect(coveredFor("ios", "background")).toBe(true);
    expect(coveredFor("android", "background")).toBe(false);
  });
});

describe("the secure window", () => {
  it("is on while the screen is open on Android and off when it closes; iOS never touches it", () => {
    const calls: Array<boolean> = [];
    const close = secureWhileOpen("android", (on) => calls.push(on));
    expect(calls).toEqual([true]);
    close();
    expect(calls).toEqual([true, false]);

    const ios: Array<boolean> = [];
    secureWhileOpen("ios", (on) => ios.push(on))();
    expect(ios).toEqual([]);
  });

  it("reasserts secure on each Android open, keeps it until the last closes, and ignores repeat closes", () => {
    const calls: Array<boolean> = [];
    const closeFirst = secureWhileOpen("android", (on) => calls.push(on));
    const closeSecond = secureWhileOpen("android", (on) => calls.push(on));
    expect(calls).toEqual([true, true]);

    closeFirst();
    closeFirst();
    expect(calls).toEqual([true, true]);

    closeSecond();
    closeSecond();
    expect(calls).toEqual([true, true, false]);
  });
});
