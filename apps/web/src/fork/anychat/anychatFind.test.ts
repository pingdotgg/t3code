import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { anychatFindResult, anychatFindResults } from "./anychatFind";
import { anychatEntries } from "./anychatSource";

const thread = {
  environmentId: EnvironmentId.make("environment-1"),
  project: "t3",
  threadId: ThreadId.make("thread-1"),
};
const entriesOf = (
  messages: ReadonlyArray<{ id: string; role: string; text: string; files?: Array<string> }>,
) =>
  anychatEntries(
    [],
    messages.map((message) => ({ ts: "2026-12-02T00:00:01Z", ...message })),
    thread,
  );

describe("anychatFindResult", () => {
  const entries = entriesOf([
    { id: "m-1", role: "user", text: "Ship the plan" },
    { id: "notice-1", role: "system", text: "plan notice" },
    { id: "m-2", role: "agent", text: "The plan ships. Plan B too." },
  ]);
  const find = (query: string, extra = {}) =>
    anychatFindResult(entries, { query, cwd: undefined, skills: [], ...extra });

  it("counts matches in user and agent messages, not notices", () => {
    const result = find("plan");
    expect(result?.totalMatches).toBe(3);
    expect(result?.activeIndex).toBe(0);
    expect(result?.match).toEqual({ entryId: "m-1", runId: null, occurrence: 0 });
    // Each step searches again from the shown match, so there is no index to go stale.
    expect(result?.navigation).toBeUndefined();
  });

  it("steps from a start match and wraps", () => {
    expect(find("plan", { start: { entryId: "m-1", occurrence: 0 }, offset: 1 })).toMatchObject({
      activeIndex: 1,
      match: { entryId: "m-2", runId: null, occurrence: 0 },
    });
    expect(find("plan", { start: { entryId: "m-2", occurrence: 1 }, offset: 1 })?.match).toEqual({
      entryId: "m-1",
      runId: null,
      occurrence: 0,
    });
    expect(find("  ")).toBeNull();
  });

  it("stays in range when the stepped-from match is gone", () => {
    const start = { entryId: "m-2", occurrence: 1 };
    const edited = entriesOf([{ id: "m-1", role: "user", text: "Ship the plan" }]);
    const result = anychatFindResult(edited, {
      query: "plan",
      start,
      offset: 1,
      cwd: undefined,
      skills: [],
    });
    expect(result).toMatchObject({ totalMatches: 1, activeIndex: 0 });
    expect(result?.match).toEqual({ entryId: "m-1", runId: null, occurrence: 0 });
    expect(
      anychatFindResult([], { query: "plan", start, offset: 1, cwd: undefined, skills: [] }),
    ).toMatchObject({ totalMatches: 0, activeIndex: 0, match: null });
  });

  it("finds no empty-answer label under an agent's files", () => {
    const files = entriesOf([{ id: "a-1", role: "agent", text: "", files: ["plan.pdf"] }]);
    for (const query of ["empty", "response"]) {
      expect(anychatFindResult(files, { query, cwd: undefined, skills: [] })?.totalMatches).toBe(0);
    }
  });
});

describe("anychatFindResults", () => {
  const entries = entriesOf([{ id: "m-1", role: "user", text: "Ship the plan" }]);
  const query = {
    open: true,
    query: "plan",
    start: undefined,
    offset: 0,
    navigationId: 3,
    theme: "light" as const,
    skills: [],
  };

  it("reports loading or error instead of zero matches while the page is unavailable", () => {
    const refresh = () => {};
    for (const status of ["pending", "loading"] as const) {
      expect(
        anychatFindResults({ status, entries: [], error: null, refresh, cwd: undefined }, query),
      ).toEqual({
        data: null,
        error: null,
        isPending: true,
        navigationId: 3,
        refresh,
      });
    }
    expect(
      anychatFindResults(
        { status: "error", entries: [], error: "boom", refresh, cwd: undefined },
        query,
      ),
    ).toEqual({
      data: null,
      error: "boom",
      isPending: false,
      navigationId: 3,
      refresh,
    });
    expect(
      anychatFindResults(
        { status: "disabled", entries: [], error: null, refresh, cwd: undefined },
        query,
      ),
    ).toEqual({
      data: null,
      error: "Chat history unavailable",
      isPending: false,
      navigationId: 3,
      refresh,
    });
    expect(
      anychatFindResults({ status: "ready", entries, error: null, refresh, cwd: undefined }, query),
    ).toMatchObject({
      error: null,
      isPending: false,
      navigationId: 3,
      refresh,
      data: { totalMatches: 1, activeIndex: 0 },
    });
  });
});
