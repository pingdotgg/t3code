import { ThreadId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";

import { memoryShell } from "../../services/T3Server.test-fixtures.ts";
import { notificationKindOf } from "./ThreadNotifications.ts";

it("toasts a newly completed run on another thread, not a thread marked unread", () => {
  const base = memoryShell.threads[0]!;
  const done = {
    ...base,
    id: ThreadId.make("thread-2"),
    latestRunCompletedAt: "2026-11-25T22:05:00.000Z",
  };
  const seenBefore = { approval: false, completedAt: null };
  assert.strictEqual(notificationKindOf(done, seenBefore), "completion");
  // Marking the thread unread moves nothing the toast is about.
  const unread = { ...done, lastVisitedAt: "2026-11-25T22:00:00.000Z" };
  assert.strictEqual(
    notificationKindOf(unread, { approval: false, completedAt: done.latestRunCompletedAt }),
    null,
  );
});
