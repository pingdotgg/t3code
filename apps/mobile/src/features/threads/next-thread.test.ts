import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { makeThreadShellFixture } from "../../test-fixtures";
import { planNextUnsettledThread } from "./next-thread";

const environmentId = EnvironmentId.make("environment-test");
const NOW = "2026-06-01T12:00:00.000Z";

function thread(id: string, overrides: Parameters<typeof makeThreadShellFixture>[0] = {}) {
  return makeThreadShellFixture({
    id: ThreadId.make(id),
    environmentId,
    createdAt: "2026-06-01T10:00:00.000Z",
    ...overrides,
  });
}

describe("planNextUnsettledThread", () => {
  it("returns the next thread in list order", () => {
    const threads = [thread("a"), thread("b"), thread("c")];
    expect(
      planNextUnsettledThread({ threads, current: threads[0]!, now: NOW, wrap: false })?.id,
    ).toBe(ThreadId.make("b"));
  });

  it("skips settled, snoozed, and archived threads", () => {
    const threads = [
      thread("a"),
      thread("settled", { settledOverride: "settled" }),
      thread("snoozed", { snoozedUntil: "2026-06-01T13:00:00.000Z" }),
      thread("archived", { archivedAt: "2026-06-01T11:00:00.000Z" }),
      thread("b"),
    ];
    expect(
      planNextUnsettledThread({ threads, current: threads[0]!, now: NOW, wrap: false })?.id,
    ).toBe(ThreadId.make("b"));
  });

  it("treats an expired snooze as eligible", () => {
    const threads = [thread("a"), thread("woke", { snoozedUntil: "2026-06-01T11:00:00.000Z" })];
    expect(
      planNextUnsettledThread({ threads, current: threads[0]!, now: NOW, wrap: false })?.id,
    ).toBe(ThreadId.make("woke"));
  });

  it("wraps to the top only when asked", () => {
    const threads = [thread("a"), thread("b")];
    expect(
      planNextUnsettledThread({ threads, current: threads[1]!, now: NOW, wrap: false }),
    ).toBeNull();
    expect(
      planNextUnsettledThread({ threads, current: threads[1]!, now: NOW, wrap: true })?.id,
    ).toBe(ThreadId.make("a"));
  });

  it("excludes co-settled threads in a bulk settle", () => {
    const threads = [thread("a"), thread("b"), thread("c")];
    expect(
      planNextUnsettledThread({
        threads,
        current: threads[0]!,
        now: NOW,
        wrap: true,
        exclude: [threads[1]!],
      })?.id,
    ).toBe(ThreadId.make("c"));
  });

  it("returns null when the current thread is not in the list", () => {
    const threads = [thread("a")];
    expect(
      planNextUnsettledThread({ threads, current: thread("missing"), now: NOW, wrap: true }),
    ).toBeNull();
  });
});
