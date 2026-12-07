import { BoardCardId, EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { followedPath, useBoardUiStore } from "./boardUiStore";

const key = (name: string) => ({
  environmentId: EnvironmentId.make("env"),
  cardId: BoardCardId.make(`card:${name}`),
});
const names = (path: ReadonlyArray<ReturnType<typeof key>>) =>
  path.map((entry) => entry.cardId.replace("card:", ""));

describe("the way back from an open card", () => {
  it("adds a card opened from the open one, and goes back to one already on the way", () => {
    const toTask = followedPath([key("pay")], key("form"));
    expect(names(toTask)).toEqual(["pay", "form"]);
    // From the task to its requirement: that is going back, not a third stop.
    expect(names(followedPath(toTask, key("pay")))).toEqual(["pay"]);
    expect(names(followedPath(toTask, key("form")))).toEqual(["pay", "form"]);
    expect(names(followedPath(toTask, key("design")))).toEqual(["pay", "form", "design"]);
  });
});

describe("going back from a card that is gone", () => {
  it("moves in one press when the open card was deleted", () => {
    const store = useBoardUiStore.getState();
    store.openCardDetail("thread:a", key("pay"));
    store.followCard("thread:a", key("form"));
    // "form" is deleted elsewhere; the panel shows "pay", and back leaves it.
    const exists = (entry: ReturnType<typeof key>) => entry.cardId !== key("form").cardId;
    useBoardUiStore.getState().backFromCard("thread:a", exists);
    expect(useBoardUiStore.getState().cardPaths["thread:a"]).toEqual([]);
  });

  it("keeps the panel's way back when the page toggles its archive", () => {
    const store = useBoardUiStore.getState();
    store.openCardDetail("thread:a", key("pay"));
    store.followCard("thread:a", key("form"));
    store.setShowArchive(true);
    expect(names(useBoardUiStore.getState().cardPaths["thread:a"] ?? [])).toEqual(["pay", "form"]);
  });
});

describe("each thread's panel", () => {
  it("keeps its own open card, starting from the thread's card until it moves", () => {
    const store = useBoardUiStore.getState();
    store.openCardDetail("thread:b", key("pay"));
    // Thread c has not opened anything: its panel starts on its own card, and back leaves it.
    useBoardUiStore.getState().backFromCard("thread:c", () => true, [key("webhook")]);
    useBoardUiStore.getState().followCard("thread:d", key("form"), [key("pay")]);
    const paths = useBoardUiStore.getState().cardPaths;
    expect(names(paths["thread:b"] ?? [])).toEqual(["pay"]);
    expect(paths["thread:c"]).toEqual([]);
    expect(names(paths["thread:d"] ?? [])).toEqual(["pay", "form"]);
  });

  it("keeps its own tab, so switching threads does not change another's", () => {
    useBoardUiStore.getState().setPanelView("thread:e", "timeline");
    useBoardUiStore.getState().setPanelView("thread:f", "today");
    const views = useBoardUiStore.getState().panelViews;
    expect(views["thread:e"]).toBe("timeline");
    expect(views["thread:f"]).toBe("today");
    expect(views["thread:g"]).toBeUndefined();
  });
});
