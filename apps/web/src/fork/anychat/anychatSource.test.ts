import { type AnychatMessage, EnvironmentId, MessageId, RunId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { TimelineEntry } from "../../session-logic";
import {
  type AnychatSource,
  anychatCitedHistory,
  anychatEntries,
  anychatTimeline,
  withAnychatCards,
} from "./anychatSource";

const thread = {
  environmentId: EnvironmentId.make("environment-1"),
  project: "t3",
  threadId: ThreadId.make("thread-1"),
};
const message = (
  id: string,
  role: string,
  text: string,
  ts = "2026-12-02T00:00:01Z",
  files?: ReadonlyArray<string>,
): AnychatMessage => ({ id, role, text, ts, ...(files ? { files } : {}) });

const card = (id: string, createdAt: string): TimelineEntry => ({
  id,
  kind: "html-render",
  createdAt,
  runId: RunId.make("run-1"),
  htmlRender: {} as never,
});

describe("anychatEntries", () => {
  it("adapts each role to a native message in the page's order", () => {
    const entries = anychatEntries(
      [],
      [
        message("m-2", "user", "Draw it", "2026-12-02T00:00:01Z", ["sketch.png"]),
        message("m-1", "agent", "Here it is", "2026-12-02T00:00:01Z"),
        message("notice-1", "system", "Agent restarted", "2026-12-02T00:00:02Z"),
        message("x-1", "tool", "ignored"),
      ],
      thread,
    );
    expect(entries.map((entry) => entry.id)).toEqual(["m-2", "m-1", "notice-1"]);
    expect(entries[0]).toEqual({
      id: "m-2",
      kind: "message",
      createdAt: "2026-12-02T00:00:01Z",
      message: {
        id: MessageId.make("m-2"),
        role: "user",
        text: "Draw it",
        runId: null,
        streaming: false,
        createdAt: "2026-12-02T00:00:01Z",
        updatedAt: "2026-12-02T00:00:01Z",
        anychatFiles: { ...thread, names: ["sketch.png"] },
      },
    });
    const roles = entries.map((entry) => (entry.kind === "message" ? entry.message.role : null));
    expect(roles).toEqual(["user", "assistant", "system"]);
    expect(entries[1]?.kind === "message" && entries[1].message.anychatFiles).toBe(undefined);
  });

  it("keeps an unchanged message's entry and replaces an edited one", () => {
    const first = anychatEntries(
      [],
      [message("m-1", "user", "Hi"), message("m-2", "agent", "Hello")],
      thread,
    );
    const next = anychatEntries(
      first,
      [message("m-1", "user", "Hi"), message("m-2", "agent", "Hello again")],
      thread,
    );
    expect(next[0]).toBe(first[0]);
    expect(next[1]).not.toBe(first[1]);
  });
});

describe("withAnychatCards", () => {
  it("places T3 cards by time and drops every other T3 row", () => {
    const entries = anychatEntries(
      [],
      [
        message("m-1", "user", "a", "2026-12-02T00:00:01Z"),
        message("m-2", "agent", "b", "2026-12-02T00:00:03Z"),
      ],
      thread,
    );
    const t3: TimelineEntry[] = [
      card("early", "2026-12-02T00:00:00.500Z"),
      { ...entries[0]!, id: "t3-message" },
      card("tie", "2026-12-02T00:00:03.000Z"),
      card("late", "2026-12-02T00:00:09.000Z"),
    ];
    expect(withAnychatCards(entries, t3).map((entry) => entry.id)).toEqual([
      "early",
      "m-1",
      "m-2",
      "tie",
      "late",
    ]);
    expect(withAnychatCards(entries, [])).toBe(entries);
  });
});

describe("anychatTimeline", () => {
  const source = (status: AnychatSource["status"]): AnychatSource => ({
    status,
    entries: status === "ready" ? anychatEntries([], [message("m-1", "user", "Hi")], thread) : [],
    busy: false,
    error: null,
    refresh: () => {},
  });
  const cards = [card("visual", "2026-12-02T00:00:00.500Z")];

  it("shows T3's cards only with anychat's messages", () => {
    for (const status of ["pending", "loading", "error", "disabled"] as const) {
      expect(anychatTimeline(source(status), cards, "thread-1").entries).toEqual([]);
    }
    expect(anychatTimeline(source("ready"), cards, "thread-1")).toEqual({
      entries: [cards[0], expect.objectContaining({ id: "m-1" })],
      repliesChosen: true,
      rememberKey: "thread-1\u0000anychat",
    });
  });
});

describe("anychatCitedHistory", () => {
  const ready = (entries: ReadonlyArray<TimelineEntry>): AnychatSource => ({
    status: "ready",
    entries,
    busy: false,
    error: null,
    refresh: () => {},
  });
  const entries = anychatEntries([], [message("m-1", "agent", "Answer")], thread);

  it("finds a loaded message and fails a missing one only once loaded", () => {
    expect(anychatCitedHistory(ready(entries), "m-1")).toEqual({ _tag: "found" });
    expect(anychatCitedHistory(ready(entries), "m-9")).toEqual({ _tag: "failed" });
    expect(
      anychatCitedHistory(
        { status: "loading", entries: [], busy: false, error: null, refresh: () => {} },
        "m-9",
      ),
    ).toEqual({ _tag: "loading" });
    expect(
      anychatCitedHistory(
        { status: "error", entries: [], busy: false, error: "x", refresh: () => {} },
        "m-1",
      ),
    ).toEqual({ _tag: "failed" });
  });
});
