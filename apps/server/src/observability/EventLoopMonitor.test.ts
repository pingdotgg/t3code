import { assert, describe, it } from "@effect/vitest";
import { noteSpanEnd, noteSpanStart, recentSpanActivity } from "@t3tools/shared/observability";

import { makeLagTracker } from "./EventLoopMonitor.ts";

describe("makeLagTracker", () => {
  it("reports a stall that starts right after an on-demand sample", () => {
    const lag = makeLagTracker(1_000, 0);
    for (let now = 1_000; now <= 20_000; now += 1_000) lag.tick(now);
    // A connecting client samples, then the loop blocks until the scheduled sample runs.
    assert.strictEqual(lag.take(20_000), 0);
    assert.strictEqual(lag.take(35_200), 14_200);
    lag.tick(35_210);
    assert.strictEqual(lag.take(36_000), 0);
  });
});

describe("recentSpanActivity", () => {
  it("lists in-flight spans first, then ended spans newest first, capped", () => {
    noteSpanStart("slow.blocked", "id-blocked", 1_000);
    noteSpanStart("fast.older", "id-old", 2_000);
    noteSpanEnd("id-old", 3_000);
    noteSpanStart("fast.newest", "id-new", 4_000);
    noteSpanEnd("id-new", 5_000);
    noteSpanStart("fast.pending", "id-pending", 6_000);

    const snapshot = recentSpanActivity(10_000, 20_000, 3);
    assert.deepStrictEqual(
      snapshot.map((entry) => entry.name),
      ["slow.blocked", "fast.pending", "fast.newest"],
    );
    assert.strictEqual(snapshot[0]?.endedAtMs, undefined);
    noteSpanEnd("id-blocked", 7_000);
    noteSpanEnd("id-pending", 8_000);
  });

  it("keeps an in-flight span however old it is, drops ended ones outside the window", () => {
    noteSpanStart("hours.old.blocked", "id-ancient", 1_000);
    noteSpanStart("recent", "id-recent", 9_500);
    noteSpanEnd("id-recent", 9_800);

    const snapshot = recentSpanActivity(10_000, 1_000, 10);
    assert.deepStrictEqual(
      snapshot.map((entry) => entry.name),
      ["hours.old.blocked", "recent"],
    );
    noteSpanEnd("id-ancient", 10_100);
  });

  it("never lets the ring grow past its capacity", () => {
    for (let index = 0; index < 400; index += 1) {
      noteSpanStart(`spam.${index}`, `spam-${index}`, 10_000 + index);
      noteSpanEnd(`spam-${index}`, 10_000 + index + 1);
    }
    const snapshot = recentSpanActivity(10_500, 60_000, 500);
    assert.ok(snapshot.length <= 256, `ring leaked: ${snapshot.length}`);
    assert.ok(snapshot.every((entry) => entry.name.startsWith("spam.")));
    // Newest ended entries first: the ring kept the last 256, so spam.399 leads.
    assert.strictEqual(snapshot[0]?.name, "spam.399");
  });
});
