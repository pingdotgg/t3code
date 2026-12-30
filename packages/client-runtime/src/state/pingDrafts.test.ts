import { expect, it, vi } from "vite-plus/test";
import {
  createDraftQueue,
  draftDestination,
  restoreDraft,
  toWireDraft,
  wireDraftId,
} from "./pingDrafts.ts";

it("coalesces typing across threads and keeps a send's deletion ahead of a late acknowledgement", async () => {
  vi.useFakeTimers({ now: 0 });
  try {
    const queue = createDraftQueue();
    const first = Promise.withResolvers<readonly { id: string; updatedAt: number }[]>();
    const save = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue([]);
    const id = "g:general";
    const value = { text: "first", attachments: [], updatedAt: 1 };
    const version = { stamp: null };
    queue.put({ id, value }, save, version);
    await vi.advanceTimersByTimeAsync(0);
    expect(save).toHaveBeenCalledTimes(1);
    expect(queue.get(id)?.value).toEqual(value);
    const thread = id + ":" + "a".repeat(64);
    queue.put({ id: thread, value }, save);
    const edited = { ...value, text: "changed" };
    queue.put({ id: thread, value: edited, expectedUpdatedAt: null }, save);
    queue.put({ id, value: null }, save, version);
    first.resolve([{ id, updatedAt: 2 }]);
    await vi.advanceTimersByTimeAsync(999);
    expect(save).toHaveBeenCalledTimes(1);
    expect(queue.get(id)?.value).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(save).toHaveBeenLastCalledWith([
      { id: thread, value: edited, expectedUpdatedAt: null },
      { id, value: null, expectedUpdatedAt: 2 },
    ]);
    expect(queue.get(id)).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

it("restores a thread's direct parent, channel choice and picked person even when names collide", () => {
  const rootId = "a".repeat(64);
  const chosen = { displayName: "Sam", pubkey: "b".repeat(64) };
  const draft = {
    text: "@Sam @here",
    attachments: [],
    picked: [chosen],
    groupMention: "here",
    replyTo: "c".repeat(64),
    alsoToChannel: true,
  } as const;
  const wire = toWireDraft(draft, 42);
  expect(wire.mentions).toEqual([chosen.pubkey]);
  expect(draftDestination(wireDraftId("g:general/" + rootId))).toEqual({
    key: "g:general",
    rootId,
  });
  expect(restoreDraft(wire, { people: [{ ...chosen, pubkey: "d".repeat(64) }, chosen] })).toEqual(
    draft,
  );
});

it("retries a lost deletion without another keystroke and keeps its original version", async () => {
  vi.useFakeTimers({ now: 0 });
  try {
    const queue = createDraftQueue();
    const save = vi.fn().mockResolvedValueOnce(false).mockResolvedValue("conflict");
    const change = { id: "g:alpha", value: null, expectedUpdatedAt: 12 };
    queue.put(change, save);
    await vi.advanceTimersByTimeAsync(5000);
    expect(save).toHaveBeenCalledTimes(2);
    expect(save).toHaveBeenLastCalledWith([{ ...change, previousDraft: null }]);
    expect(queue.get(change.id)).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

it("isolates oversized text, discards a stale deletion and still saves other drafts", async () => {
  vi.useFakeTimers({ now: 0 });
  try {
    const queue = createDraftQueue();
    const save = vi
      .fn()
      .mockResolvedValueOnce("too-large")
      .mockResolvedValueOnce("too-large")
      .mockResolvedValueOnce("conflict")
      .mockResolvedValue([]);
    const value = { text: "x".repeat(66000), attachments: [], updatedAt: 1 };
    const warn = vi.fn();
    const large = { id: "big", value, expectedUpdatedAt: null };
    queue.put(large, save, undefined, warn);
    queue.put({ id: "stale", value: null, expectedUpdatedAt: 12 }, save);
    queue.put({ id: "ok", value: { ...value, text: "small" }, expectedUpdatedAt: null }, save);
    await vi.advanceTimersByTimeAsync(6000);
    expect(save).toHaveBeenCalledTimes(4);
    expect(queue.get("big")?.value?.text.length).toBe(66000);
    expect(queue.get("stale")).toBeUndefined();
    expect(queue.get("ok")).toBeUndefined();
    save.mockResolvedValueOnce("too-large");
    queue.put(large, save, undefined, warn);
    await vi.advanceTimersByTimeAsync(1000);
    expect(warn).toHaveBeenCalledExactlyOnceWith("too-large");
  } finally {
    vi.useRealTimers();
  }
});

it("never rebases an in-flight edit onto another computer's draft after a conflict", async () => {
  vi.useFakeTimers({ now: 0 });
  try {
    const queue = createDraftQueue();
    const version = { stamp: 7 };
    const ack = Promise.withResolvers<"conflict">();
    const save = vi.fn().mockReturnValueOnce(ack.promise);
    const warn = vi.fn();
    const id = "g:general";
    const type = (text: string) =>
      queue.put({ id, value: { text, attachments: [], updatedAt: 1 } }, save, version, warn);
    type("edit");
    await vi.advanceTimersByTimeAsync(0);
    type("edit in progress");
    ack.resolve("conflict");
    await vi.advanceTimersByTimeAsync(1000);
    type("edit completed");
    await vi.advanceTimersByTimeAsync(2000);
    expect(save).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ expectedUpdatedAt: 7 }),
    ]);
    expect(warn).toHaveBeenCalledExactlyOnceWith("conflict");
    expect(queue.get(id)).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

it("continues from an unacknowledged save without overwriting a different edit", async () => {
  vi.useFakeTimers({ now: 0 });
  try {
    const queue = createDraftQueue();
    const id = "g:general";
    const first = { text: "hello", attachments: [], updatedAt: 1 };
    const next = { ...first, text: "hello world", updatedAt: 2 };
    const version = { stamp: 7 };
    const save = vi
      .fn()
      .mockResolvedValueOnce(false)
      .mockResolvedValue([{ id, updatedAt: 10 }]);
    queue.put({ id, value: first }, save, version);
    await vi.advanceTimersByTimeAsync(0);
    queue.put({ id, value: next }, save, version);
    await vi.advanceTimersByTimeAsync(1000);
    expect(save).toHaveBeenLastCalledWith([
      { id, value: next, expectedUpdatedAt: 7, previousDraft: first },
    ]);
    expect(version.stamp).toBe(10);
  } finally {
    vi.useRealTimers();
  }
});
