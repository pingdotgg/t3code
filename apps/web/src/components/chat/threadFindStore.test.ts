import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { messageMatcher } from "@t3tools/shared/paletteSearch";
import { countThreadSearchOccurrences } from "@t3tools/shared/threadSearch";
import { describe, expect, it, vi } from "vite-plus/test";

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
  threadFindStoreOf,
  useThreadFindStore,
} from "./threadFindStore";
import { type ThreadPopout, useThreadPopoutStore } from "../../threadPopoutStore";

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

  it("gives a thread in its own window a find the main window's leaves alone", () => {
    setup();
    const popoutWindow = {} as Window;
    const popoutKey = "env-1:thread-2";
    const popout = { key: popoutKey, threadRef: otherRef, window: popoutWindow } as ThreadPopout;
    useThreadPopoutStore.setState({ popouts: [popout] });
    openThreadFindOnQuery(threadKey, { query: "main" });
    setThreadFindSelection(popoutKey, "selected");
    expect(threadFindStoreOf(popoutWindow).getState().threadKey).toBeNull();
    openThreadFind(popoutKey);
    expect(threadFindStoreOf(popoutWindow).getState()).toMatchObject({
      query: "selected",
      focusRequestId: 1,
    });
    setThreadFindSelection(popoutKey, "popout");
    expect(useThreadFindStore.getState()).toMatchObject({ threadKey, query: "main" });
    expect(threadFindStoreOf(popoutWindow).getState()).toMatchObject({
      threadKey: popoutKey,
      query: "popout",
      focusRequestId: 1,
    });

    // The route is the main window's, so leaving its thread closes its find only.
    retainThreadFindForRoute({ modalPage: false, threadRef: null });
    expect(useThreadFindStore.getState().threadKey).toBeNull();
    expect(threadFindStoreOf(popoutWindow).getState().query).toBe("popout");
    useThreadPopoutStore.setState({ popouts: [] });
  });

  it("isolates find stores and timeline navigation when the same thread mounts in two windows", () => {
    setup();
    const floatingWindow = {} as Window;
    const mainTimeline = {
      threadKey,
      view: globalThis.window,
      readPosition: vi.fn(() => ({ entryId: "main-msg", occurrence: 0 })),
      navigate: vi.fn(),
    };
    const floatingTimeline = {
      threadKey,
      view: floatingWindow,
      readPosition: vi.fn(() => ({ entryId: "floating-msg", occurrence: 0 })),
      navigate: vi.fn(),
    };
    const detachMain = attachThreadFindTimeline(mainTimeline);
    const detachFloating = attachThreadFindTimeline(floatingTimeline);
    try {
      openThreadFind(threadKey, floatingWindow);
      setThreadFindQuery(threadKey, "hello", floatingWindow);
      expect(useThreadFindStore.getState().threadKey).toBeNull();
      expect(threadFindStoreOf(floatingWindow).getState()).toMatchObject({
        threadKey,
        query: "hello",
        start: { entryId: "floating-msg", occurrence: 0 },
      });
      expect(floatingTimeline.navigate).toHaveBeenCalledTimes(1);
      expect(mainTimeline.navigate).not.toHaveBeenCalled();

      closeThreadFindIn(threadKey, floatingWindow);
      expect(threadFindStoreOf(floatingWindow).getState().threadKey).toBeNull();

      // Main-window callers that omit `view` (such as CommandPalette) still target mainTimeline, never floatingTimeline.
      openThreadFind(threadKey);
      expect(mainTimeline.navigate).toHaveBeenCalledTimes(1);
      expect(floatingTimeline.navigate).toHaveBeenCalledTimes(1);
    } finally {
      detachMain();
      detachFloating();
    }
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
