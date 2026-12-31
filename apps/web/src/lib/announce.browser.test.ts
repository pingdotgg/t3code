import { describe, expect, it, vi } from "vite-plus/test";

import { fakeTimers } from "../../test/render";
import { type ThreadPopout, useThreadPopoutStore } from "../threadPopoutStore";
import { announce } from "./announce";

function spokenText(target = document) {
  return Array.from(target.querySelectorAll('[aria-live="polite"]'), (region) =>
    region.textContent?.trim(),
  ).filter(Boolean);
}

describe("announce", () => {
  it("waits for focus to settle, then speaks waiting messages together", () => {
    using _timers = fakeTimers();
    const composer = document.createElement("textarea");
    document.body.append(composer);
    using _composer = { [Symbol.dispose]: () => composer.remove() };

    announce("Settled 1 thread, Ctrl+Z to undo");
    announce("Model: Claude Sonnet 5.5");
    vi.advanceTimersByTime(200);
    composer.focus();
    vi.advanceTimersByTime(200);
    expect(spokenText()).toEqual([]);

    vi.advanceTimersByTime(50);
    expect(spokenText()).toEqual(["Settled 1 thread, Ctrl+Z to undo. Model: Claude Sonnet 5.5"]);
  });

  it("speaks in the pop-out the user works in, or the main window once it closes", () => {
    using _timers = fakeTimers();
    const view = window.open("about:blank", "", "popup,width=480,height=320");
    if (!view) throw new Error("expected pop-out window to open");
    using _popout = {
      [Symbol.dispose]: () => {
        useThreadPopoutStore.setState({ popouts: [], workingKey: null });
        view.close();
      },
    };
    const popout = { key: "env:thread-1", window: view } as ThreadPopout;
    useThreadPopoutStore.setState({ popouts: [popout], workingKey: popout.key });

    announce("Pinned 1 thread");
    vi.advanceTimersByTime(200);
    view.document.body.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    vi.advanceTimersByTime(200);
    expect(spokenText(view.document)).toEqual([]);
    vi.advanceTimersByTime(50);
    expect(spokenText(view.document)).toEqual(["Pinned 1 thread"]);
    expect(spokenText()).toEqual([]);

    announce("Archived 1 thread, Ctrl+Z to undo");
    useThreadPopoutStore.setState({ popouts: [], workingKey: null });
    vi.advanceTimersByTime(500);
    expect(spokenText(view.document)).toEqual([]);
    expect(spokenText()).toEqual(["Archived 1 thread, Ctrl+Z to undo"]);
  });
});
