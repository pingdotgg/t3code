import { ThreadId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";

import { memoryShell } from "../../services/T3Server.test-fixtures.ts";
import { notificationKindOf, readSince } from "./ThreadNotifications.ts";

it("toasts a newly completed run on another thread, not a thread marked unread", () => {
  const base = memoryShell.threads[0]!;
  const done = {
    ...base,
    id: ThreadId.make("thread-2"),
    latestRunCompletedAt: "2026-11-25T22:05:00.000Z",
  };
  const seenBefore = {
    approval: false,
    completedAt: null,
    failed: false,
    guestMessages: 0,
    visitedAt: null,
  };
  assert.strictEqual(notificationKindOf(done, seenBefore), "completion");
  // Marking the thread unread moves nothing the toast is about.
  const unread = { ...done, lastVisitedAt: "2026-11-25T22:00:00.000Z" };
  assert.strictEqual(
    notificationKindOf(unread, {
      approval: false,
      completedAt: done.latestRunCompletedAt,
      failed: false,
      guestMessages: 0,
      visitedAt: null,
    }),
    null,
  );
});

it("announces a failed run, a usage limit and a guest's message, as apps/web", () => {
  const base = memoryShell.threads[0]!;
  const seen = {
    approval: false,
    completedAt: null,
    failed: false,
    guestMessages: 0,
    visitedAt: null,
  };
  assert.strictEqual(notificationKindOf({ ...base, status: "failed" }, seen), "failed");
  assert.strictEqual(
    notificationKindOf({ ...base, lastError: "limit", lastErrorClass: "usage_limit" }, seen),
    "limited",
  );
  // A failure already seen is not news again.
  assert.strictEqual(
    notificationKindOf({ ...base, status: "failed" }, { ...seen, failed: true }),
    null,
  );
  assert.strictEqual(notificationKindOf({ ...base, pendingGuestMessageCount: 1 }, seen), "request");
});

it("hears a thread read on another client by its later visit", () => {
  const base = memoryShell.threads[0]!;
  const seen = {
    approval: false,
    completedAt: null,
    failed: false,
    guestMessages: 0,
    visitedAt: null,
  };
  const visited = { ...base, lastVisitedAt: "2026-11-25T22:06:00.000Z" };
  assert.isTrue(readSince(visited, seen));
  assert.isFalse(readSince(visited, { ...seen, visitedAt: visited.lastVisitedAt }));
  assert.isFalse(readSince({ ...base, lastVisitedAt: null }, seen));
});
