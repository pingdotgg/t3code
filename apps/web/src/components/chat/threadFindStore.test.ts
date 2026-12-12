import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { countThreadSearchOccurrences } from "@t3tools/shared/threadSearch";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  attachThreadFindTimeline,
  closeThreadFind,
  findForMessageMatch,
  openThreadFind,
  openThreadFindOnQuery,
  retainThreadFindForRoute,
  setThreadFindQuery,
  useThreadFindStore,
} from "./threadFindStore";

const threadRef = scopeThreadRef(EnvironmentId.make("env-1"), ThreadId.make("thread-1"));
const otherRef = scopeThreadRef(EnvironmentId.make("env-1"), ThreadId.make("thread-2"));
const threadKey = "env-1:thread-1";

function setup() {
  closeThreadFind();
  const navigate = vi.fn();
  const readPosition = vi.fn(() => ({ entryId: "entry-9", occurrence: 1 }));
  return { navigate, readPosition, timeline: { threadKey, navigate, readPosition } };
}

describe("thread find store", () => {
  it("restarts an open query from the viewport of the timeline showing the thread", () => {
    const { navigate, readPosition, timeline } = setup();
    const detach = attachThreadFindTimeline(timeline);
    openThreadFind(threadKey);
    // Opening find is manual navigation; reopening it is not.
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(useThreadFindStore.getState()).toMatchObject({ threadKey, focusRequestId: 1 });

    setThreadFindQuery(threadKey, " needle ");
    expect(readPosition).toHaveBeenLastCalledWith("needle");
    // Opening again refocuses and restarts the search from where the viewport is.
    openThreadFind(threadKey);
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(useThreadFindStore.getState()).toMatchObject({
      query: " needle ",
      focusRequestId: 2,
      start: { entryId: "entry-9", occurrence: 1 },
      navigationId: 2,
      requestId: 2,
    });
    detach();
  });

  it("reads the viewport of the thread's own timeline while a side chat timeline is mounted", () => {
    const { navigate, readPosition, timeline } = setup();
    const sideChat = {
      threadKey: "env-1:side-chat",
      navigate: vi.fn(),
      readPosition: vi.fn(() => undefined),
    };
    const detachMain = attachThreadFindTimeline(timeline);
    const detachSideChat = attachThreadFindTimeline(sideChat);
    openThreadFind(threadKey);
    expect(navigate).toHaveBeenCalledTimes(1);
    setThreadFindQuery(threadKey, "needle");
    openThreadFind(threadKey);
    expect(readPosition).toHaveBeenLastCalledWith("needle");
    expect(useThreadFindStore.getState().start).toEqual({ entryId: "entry-9", occurrence: 1 });
    expect(sideChat.readPosition).not.toHaveBeenCalled();
    detachSideChat();
    detachMain();
  });

  it("keeps find over Settings and Usage, and closes it on any other route", () => {
    setup();
    openThreadFindOnQuery(threadKey, { query: "x" });
    retainThreadFindForRoute({ modalPage: false, threadRef });
    retainThreadFindForRoute({ modalPage: true, threadRef: null });
    expect(useThreadFindStore.getState()).toMatchObject({ threadKey, query: "x" });

    retainThreadFindForRoute({ modalPage: false, threadRef: otherRef });
    expect(useThreadFindStore.getState()).toMatchObject({ threadKey: null, query: "" });

    openThreadFindOnQuery(threadKey, { query: "x" });
    retainThreadFindForRoute({ modalPage: false, threadRef: null });
    expect(useThreadFindStore.getState().threadKey).toBeNull();
  });
});

describe("findForMessageMatch", () => {
  it("opens the exact message found by meaning when the query shares no words", () => {
    const messageId = MessageId.make("flat-tire");
    const find = findForMessageMatch(
      { snippet: "Bicycle tires need air", messageId, archiveMatch: true },
      "repair a puncture",
    );
    expect(find.start?.entryId).toBe(messageId);
    expect(countThreadSearchOccurrences("Bicycle tires need air", find.query)).toBeGreaterThan(0);
  });
  it("keeps the last word's decomposed accent in the find a phrase result opens", () => {
    const find = findForMessageMatch({ snippet: "Le Cafe\u0301 ouvert" }, "le cafe");
    expect(find.query).toBe("Le Cafe\u0301");
    expect(countThreadSearchOccurrences("le cafeteria", find.query)).toBe(0);
    const phrase = "First deploy the test build. Then deploy Café after approval.";
    expect(findForMessageMatch({ snippet: phrase }, "deploy cafe").query).toBe("deploy Café");
    // The snippet joins paragraphs that find searches apart, so it opens on a word instead.
    const parted = { snippet: "The alpha bravo update", quality: 1.1 };
    expect(findForMessageMatch(parted, "alpha bravo").query).toBe("alpha");
  });

  it("opens on the whole word, else a word start, not an earlier hit inside a word", () => {
    for (const before of ["auto", "e\u0301"]) {
      const find = findForMessageMatch({ snippet: `${before}resume, then Résumé` }, "resume");
      expect(find.query).toBe("Résumé");
    }
    expect(
      findForMessageMatch({ snippet: "Check autoresume before résumés" }, "resume").query,
    ).toBe("résumé");
  });

  it("starts at the snippet's hit, which the message can hold earlier too", () => {
    const messageId = MessageId.make("message-1");
    const snippet = "…offer décafé, then café with dessert.";
    expect(findForMessageMatch({ snippet, messageId }, "cafe")).toEqual({
      query: "café",
      start: {
        entryId: messageId,
        occurrence: 0,
        near: { before: "…offer décafé, then ", after: " with dessert." },
      },
    });
  });
});
