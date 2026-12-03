import {
  EnvironmentId,
  ThreadId,
  type JarvisAvailability,
  type JarvisToday,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { jarvisTodayView } from "./jarvisToday.logic";

const environmentId = EnvironmentId.make("primary");
const threadId = ThreadId.make("today-thread");
const earlierThread = { day: "2026-11-29", threadId: ThreadId.make("earlier-thread") };
const ready: JarvisToday = {
  environmentId,
  day: "2026-11-30",
  today: null,
  previous: [],
  morning: null,
  status: { availability: "ready", detail: null },
};

describe("jarvisTodayView", () => {
  it("requires a primary environment even if an old snapshot and an error exist", () => {
    expect(
      jarvisTodayView({ environmentId: null, data: { ...ready, today: threadId }, error: "drop" }),
    ).toEqual({ kind: "no-environment" });
  });

  it("waits for the first snapshot or error", () => {
    expect(jarvisTodayView({ environmentId, data: null, error: null })).toEqual({
      kind: "loading",
    });
  });

  it("fails on a stream error before the first snapshot", () => {
    expect(jarvisTodayView({ environmentId, data: null, error: "stream dropped" })).toEqual({
      kind: "failed",
    });
  });

  it.each<JarvisAvailability>([
    "ready",
    "watcher-down",
    "disabled",
    "not-installed",
    "needs-update",
  ])("opens today ahead of the earlier thread and the %s status", (availability) => {
    const data: JarvisToday = {
      ...ready,
      today: threadId,
      previous: [earlierThread],
      status: { availability, detail: "Status detail" },
    };

    expect(jarvisTodayView({ environmentId, data, error: null })).toEqual({
      kind: "open",
      threadId,
    });
  });

  it("offers start when both today and the history are empty", () => {
    expect(jarvisTodayView({ environmentId, data: ready, error: null })).toEqual({
      kind: "can-start",
      detail: null,
    });
  });

  it("offers start even with an earlier thread and suppresses ready status detail", () => {
    const data: JarvisToday = {
      ...ready,
      previous: [earlierThread],
      status: { availability: "ready", detail: "Status detail" },
    };

    expect(jarvisTodayView({ environmentId, data, error: null })).toEqual({
      kind: "can-start",
      detail: null,
    });
  });

  it.each(["The watcher stopped.", null])("offers start with watcher detail %s", (detail) => {
    const data: JarvisToday = { ...ready, status: { availability: "watcher-down", detail } };

    expect(jarvisTodayView({ environmentId, data, error: null })).toEqual({
      kind: "can-start",
      detail,
    });
  });

  it.each(["disabled", "not-installed", "needs-update"] as const)(
    "keeps the %s availability and its detail when today is empty",
    (availability) => {
      const data: JarvisToday = { ...ready, status: { availability, detail: "Status detail" } };

      expect(jarvisTodayView({ environmentId, data, error: null })).toEqual({
        kind: "unavailable",
        availability,
        detail: "Status detail",
      });
    },
  );

  it("keeps an existing snapshot when the stream drops", () => {
    const data: JarvisToday = { ...ready, today: threadId };

    expect(jarvisTodayView({ environmentId, data, error: "stream dropped" })).toEqual({
      kind: "open",
      threadId,
    });
  });
});
