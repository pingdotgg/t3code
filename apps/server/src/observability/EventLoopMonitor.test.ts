import { assert, describe, it } from "@effect/vitest";
import { noteSpanEnd, noteSpanStart, recentSpanActivity } from "@t3tools/shared/observability";

import { makeLagTracker } from "./EventLoopMonitor.ts";

describe("makeLagTracker", () => {
  it("reports a stall that starts right after an on-demand sample", () => {
    const lag = makeLagTracker(1_000, 0);
    for (let now = 1_000; now <= 20_000; now += 1_000) lag.tick(now);
    // A connecting client samples, then the loop blocks until the scheduled sample runs.
    assert.strictEqual(lag.take(20_000).lagMs, 0);
    const lagged = lag.take(35_200);
    assert.strictEqual(lagged.lagMs, 14_200);
    // The window is anchored to the gap the stall occupied, not to the later take.
    assert.strictEqual(lagged.startedAgoMs, 15_200);
    assert.strictEqual(lagged.endedAgoMs, 0);
    assert.strictEqual(lag.take(35_300).lagMs, 0);
  });

  it("anchors the window to a stall early in the sampling interval", () => {
    const lag = makeLagTracker(1_000, 0);
    lag.tick(1_000);
    // A 3 s stall early in the interval; the 1 s lag timer resumes after it and the
    // 30 s sample fires long after the stall ended.
    lag.tick(5_000);
    for (let now = 6_000; now <= 29_000; now += 1_000) lag.tick(now);
    const lagged = lag.take(30_000);
    assert.strictEqual(lagged.lagMs, 3_000);
    assert.strictEqual(lagged.startedAgoMs, 29_000);
    assert.strictEqual(lagged.endedAgoMs, 25_000);
  });
});

describe("recentSpanActivity", () => {
  it("lists in-flight spans first, then spans overlapping the window, capped", () => {
    noteSpanStart("slow.blocked", "id-blocked", 1_000);
    noteSpanStart("fast.older", "id-old", 2_000);
    noteSpanEnd("id-old", 3_000);
    // Started before the window and ended inside it: it covered the stall and survives.
    noteSpanStart("fast.ended.late", "id-late", 3_400);
    noteSpanEnd("id-late", 3_600);
    noteSpanStart("fast.newest", "id-new", 4_000);
    noteSpanEnd("id-new", 5_000);
    noteSpanStart("fast.pending", "id-pending", 6_000);

    const snapshot = recentSpanActivity(3_500, 10_000, 3);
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

    const snapshot = recentSpanActivity(9_000, 10_000, 10);
    assert.deepStrictEqual(
      snapshot.map((entry) => entry.name),
      ["hours.old.blocked", "recent"],
    );
    noteSpanEnd("id-ancient", 10_100);
  });

  it("keeps spans that ran during a stall anchored earlier in the sampling interval", () => {
    // The ring is module state shared with the tests above; this window sits in the gap
    // between their spans. The stall happened ~25 s before the record; a span covered it,
    // a later one did not.
    noteSpanStart("stall.coverer", "id-cover", 15_000);
    noteSpanEnd("id-cover", 15_800);
    noteSpanStart("later.unrelated", "id-later", 29_000);
    noteSpanEnd("id-later", 29_500);

    const snapshot = recentSpanActivity(14_500, 16_200, 10);
    assert.deepStrictEqual(
      snapshot.map((entry) => entry.name),
      ["stall.coverer"],
    );
  });

  it("never lets the ring grow past its capacity", () => {
    for (let index = 0; index < 400; index += 1) {
      noteSpanStart(`spam.${index}`, `spam-${index}`, 50_000 + index);
      noteSpanEnd(`spam-${index}`, 50_000 + index + 1);
    }
    const snapshot = recentSpanActivity(49_000, 51_000, 500);
    assert.ok(snapshot.length <= 256, `ring leaked: ${snapshot.length}`);
    assert.ok(snapshot.every((entry) => entry.name.startsWith("spam.")));
    // Newest ended entries first: the ring kept the last 256, so spam.399 leads.
    assert.strictEqual(snapshot[0]?.name, "spam.399");
  });
});
