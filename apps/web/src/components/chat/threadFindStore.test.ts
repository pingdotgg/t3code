import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { messageMatcher } from "@t3tools/shared/paletteSearch";
import { countThreadSearchOccurrences } from "@t3tools/shared/threadSearch";
import { describe, expect, it, vi } from "vite-plus/test";

import { hostRightPanel } from "../../rightPanelStore";

import {
  attachThreadFindTimeline,
  closeThreadFind,
  closeThreadFindIn,
  findForMessageMatch,
  openThreadFind,
  openThreadFindOnQuery,
  retainThreadFindForRoute,
  setThreadFindQuery,
  setThreadFindSelection,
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

  it("opens a search result's find for a thread before its timeline shows it", () => {
    const { navigate, readPosition, timeline } = setup();
    const detach = attachThreadFindTimeline({ ...timeline, threadKey: "env-1:thread-2" });
    openThreadFindOnQuery(threadKey, { query: "Café", start: { entryId: "m", occurrence: 0 } });
    expect(useThreadFindStore.getState()).toMatchObject({
      threadKey,
      query: "Café",
      start: { entryId: "m", occurrence: 0 },
    });
    // Another thread's timeline does not answer for this one.
    setThreadFindQuery(threadKey, "Caf");
    expect(readPosition).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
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
    setThreadFindSelection(sideChat.threadKey, "side");
    openThreadFind(threadKey);
    expect(readPosition).toHaveBeenLastCalledWith("needle");
    expect(useThreadFindStore.getState().start).toEqual({ entryId: "entry-9", occurrence: 1 });
    expect(sideChat.readPosition).not.toHaveBeenCalled();
    openThreadFindOnQuery(threadKey, { query: "other" });
    closeThreadFindIn(threadKey);
    openThreadFind(sideChat.threadKey);
    expect(useThreadFindStore.getState()).toMatchObject({ query: "side", seed: null });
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

    setThreadFindSelection("env-1:thread-2", "unrelated");
    openThreadFindOnQuery(threadKey, { query: "x" });
    retainThreadFindForRoute({ modalPage: false, threadRef });
    expect(useThreadFindStore.getState()).toMatchObject({ threadKey, seed: null });
    retainThreadFindForRoute({ modalPage: false, threadRef: null });
    expect(useThreadFindStore.getState().threadKey).toBeNull();
  });

  it("keeps a side chat's find on its parent's route while the side chat is shown there", () => {
    setup();
    const unhost = hostRightPanel(otherRef, threadRef);
    openThreadFindOnQuery("env-1:thread-2", { query: "x" });
    retainThreadFindForRoute({ modalPage: true, threadRef: null });
    retainThreadFindForRoute({ modalPage: false, threadRef });
    expect(useThreadFindStore.getState()).toMatchObject({
      threadKey: "env-1:thread-2",
      query: "x",
    });
    // A route to the side chat itself shows it too, even while its pane is still hosted.
    retainThreadFindForRoute({ modalPage: false, threadRef: otherRef });
    expect(useThreadFindStore.getState().threadKey).toBe("env-1:thread-2");

    unhost();
    retainThreadFindForRoute({ modalPage: false, threadRef });
    expect(useThreadFindStore.getState().threadKey).toBeNull();
  });
});

describe("findForMessageMatch", () => {
  it("opens find on the longest word as the snippet writes it, at the matched message", () => {
    expect(
      findForMessageMatch(
        { snippet: "The cafeteria, then the Café", messageId: MessageId.make("message-1") },
        "cafe",
      ),
    ).toEqual({
      query: "Café",
      start: {
        entryId: "message-1",
        occurrence: 0,
        near: { before: "The cafeteria, then the ", after: "" },
      },
    });
    expect(findForMessageMatch({ snippet: "fix the sidebar lag" }, "fix sidebar")).toEqual({
      query: "sidebar",
    });
    // The whole query, when the snippet holds it as typed.
    expect(findForMessageMatch({ snippet: "then Vp  run dev again" }, "vp run dev")).toEqual({
      query: "Vp  run dev",
    });
    expect(findForMessageMatch({ snippet: "cafe opening; Café open" }, '"cafe open"')).toEqual({
      query: "Café open",
    });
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

describe("findForMessageMatch", () => {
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

  it("opens on the longest word the snippet shows when it ends before the longest", () => {
    // "configuración" follows past the snippet's end, and find cannot match it unaccented.
    const cut = "Please fix the sidebar…";
    expect(findForMessageMatch({ snippet: cut }, "fix configuracion").query).toBe("fix");
    expect(findForMessageMatch({ snippet: cut }, "fix sidebar").query).toBe("sidebar");
  });

  it("keeps touching hits of an unquoted query apart, so find keeps the query as typed", () => {
    for (const [snippet, query, occurrences] of [
      ["errorerror, then error.", "error", 3],
      ["waiting...... done...", "...", 3],
    ] as const) {
      const match = messageMatcher(query)(snippet)!;
      const find = findForMessageMatch({ snippet, quality: match.quality }, query);
      expect(find.query).toBe(query);
      expect(countThreadSearchOccurrences(snippet, find.query)).toBe(occurrences);
    }
  });
});
